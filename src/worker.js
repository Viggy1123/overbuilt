// Overbuilt / Code Blue — Claude judge API.
// Static game files are served from ./public; only /api/* reaches this code.
//
// Secrets (Cloudflare dashboard → Worker → Settings → Variables and Secrets):
//   ANTHROPIC_API_KEY, TURNSTILE_SITE_KEY, TURNSTILE_SECRET, SESSION_SECRET
// Plain vars (wrangler.jsonc): ALLOWED_COUNTRIES, MODEL
// Durable Objects: Board (daily score curve + top 5), Room (1v1 live rooms).

import { DurableObject } from 'cloudflare:workers';

const SESSION_HOURS = 3;
const MAX_ANSWER = 80;
const MAX_KNOWN = 3000;

export default {
  async fetch(req, env, ctx) {
    const url = new URL(req.url);
    try {
      if (url.pathname === '/api/config') return config(env);
      if (url.pathname === '/api/session' && req.method === 'POST') return session(req, env);
      if (url.pathname === '/api/judge' && req.method === 'POST') return judge(req, env, ctx);
      if (url.pathname === '/api/board' && req.method === 'GET') return board(url, env);
      if (url.pathname === '/api/score' && req.method === 'POST') return score(req, env);
      if (url.pathname === '/api/name' && req.method === 'POST') return setName(req, env);
      if (url.pathname === '/api/room' && req.method === 'POST') return newRoom(req, env);
      if (url.pathname === '/api/join' && req.method === 'POST') return joinRoom(req, env);
      const rm = /^\/api\/room\/([A-Z2-9]{6})\/ws$/.exec(url.pathname);
      if (rm) return roomSocket(req, env, rm[1], url);
      const rp = /^\/api\/room\/([A-Z2-9]{6})\/poll$/.exec(url.pathname);
      if (rp && req.method === 'POST') return roomPoll(req, env, rp[1], url);
      return json({ error: 'not_found' }, 404);
    } catch (e) {
      console.error(e);
      return json({ error: 'server_error' }, 500);
    }
  },
};

// ---------- helpers ----------
const json = (o, status = 200, headers = {}) =>
  new Response(JSON.stringify(o), { status, headers: { 'content-type': 'application/json', 'cache-control': 'no-store', ...headers } });

function countryOk(req, env) {
  const allow = (env.ALLOWED_COUNTRIES || '').split(',').map(s => s.trim().toUpperCase()).filter(Boolean);
  if (!allow.length) return true;
  return allow.includes(String(req.cf?.country || '').toUpperCase());
}

async function hmac(secret, msg) {
  const key = await crypto.subtle.importKey('raw', new TextEncoder().encode(secret), { name: 'HMAC', hash: 'SHA-256' }, false, ['sign']);
  const sig = await crypto.subtle.sign('HMAC', key, new TextEncoder().encode(msg));
  return btoa(String.fromCharCode(...new Uint8Array(sig))).replace(/[+/=]/g, c => ({ '+': '-', '/': '_', '=': '' }[c]));
}

async function validSession(req, env) {
  const m = /(?:^|;\s*)ob_s=([^;]+)/.exec(req.headers.get('cookie') || '');
  if (!m) return false;
  const [exp, ip, sig] = decodeURIComponent(m[1]).split('.');
  if (!exp || !sig || Date.now() > Number(exp)) return false;
  if (ip !== (await hmac(env.SESSION_SECRET, req.headers.get('cf-connecting-ip') || '')).slice(0, 10)) return false;
  return sig === (await hmac(env.SESSION_SECRET, exp + '.' + ip));
}

// ---------- /api/config ----------
function config(env) {
  const enabled = !!(env.ANTHROPIC_API_KEY && env.TURNSTILE_SITE_KEY && env.TURNSTILE_SECRET && env.SESSION_SECRET);
  return json({ enabled, siteKey: enabled ? env.TURNSTILE_SITE_KEY : null });
}

// ---------- /api/session: Turnstile token -> short-lived signed cookie ----------
async function session(req, env) {
  if (!countryOk(req, env)) return json({ error: 'region' }, 403);
  const { token } = await req.json().catch(() => ({}));
  if (!token || typeof token !== 'string' || token.length > 4096) return json({ error: 'bad_request' }, 400);
  const ip = req.headers.get('cf-connecting-ip') || '';
  const form = new FormData();
  form.append('secret', env.TURNSTILE_SECRET);
  form.append('response', token);
  form.append('remoteip', ip);
  const v = await fetch('https://challenges.cloudflare.com/turnstile/v0/siteverify', { method: 'POST', body: form }).then(r => r.json());
  if (!v.success) return json({ error: 'bot_check_failed' }, 403);
  const exp = String(Date.now() + SESSION_HOURS * 3600e3);
  const ipTag = (await hmac(env.SESSION_SECRET, ip)).slice(0, 10);
  const val = `${exp}.${ipTag}.${await hmac(env.SESSION_SECRET, exp + '.' + ipTag)}`;
  return json({ ok: true }, 200, {
    'set-cookie': `ob_s=${encodeURIComponent(val)}; Path=/api; Max-Age=${SESSION_HOURS * 3600}; HttpOnly; Secure; SameSite=Strict`,
  });
}

// ---------- /api/judge ----------
let GAME_TEXT = null;
async function gameText(env, origin) {
  if (GAME_TEXT) return GAME_TEXT;
  const r = await env.ASSETS.fetch(new Request(origin + '/index.html'));
  GAME_TEXT = await r.text();
  return GAME_TEXT;
}
// Question text appears in the page as a JS string literal; compare without quote escapes.
const norm = s => s.replace(/\\'/g, "'").replace(/\s+/g, ' ');

async function judge(req, env, ctx) {
  if (!countryOk(req, env)) return json({ error: 'region' }, 403);
  if (!(await validSession(req, env))) return json({ error: 'no_session' }, 401);
  const ip = req.headers.get('cf-connecting-ip') || 'unknown';
  if (env.JUDGE_RL) {
    const { success } = await env.JUDGE_RL.limit({ key: ip });
    if (!success) return json({ error: 'rate_limited' }, 429);
  }
  const body = await req.json().catch(() => null);
  if (!body) return json({ error: 'bad_request' }, 400);
  const q = String(body.q || '').slice(0, 300);
  const scen = body.scen ? String(body.scen).slice(0, 600) : '';
  const answer = String(body.answer || '').trim().slice(0, MAX_ANSWER);
  const known = String(body.known || '').slice(0, MAX_KNOWN);
  const med = body.sub === 'med' || !!scen;
  if (!q || !answer) return json({ error: 'bad_request' }, 400);

  // Only questions that really exist in the game.
  const page = norm(await gameText(env, new URL(req.url).origin));
  if (!page.includes(norm(q)) || (scen && !page.includes(norm(scen)))) return json({ error: 'unknown_question' }, 400);

  // Permanent verdict store: once Claude rules on an answer, everyone gets the same result for free, across deploys.
  const vKey = ['v4', q, scen, answer.toLowerCase().replace(/[^\p{L}\p{N}]+/gu, ' ').trim()].join('|');
  const verdicts = env.VERDICTS?.get(env.VERDICTS.idFromName('all'));
  if (verdicts) {
    const hit = await verdicts.fetch('https://do/get', { method: 'POST', body: JSON.stringify({ k: vKey }) }).then(r => r.json()).catch(() => null);
    if (hit && hit.found) return json(hit.res);
  }

  const prompt = scen ? scenarioPrompt(scen, q, known, answer) : triviaPrompt(q, known, answer, body.sub === 'hr' || body.sub === 'cosmo' ? body.sub : med ? 'med' : 'eng');
  const r = await fetch('https://api.anthropic.com/v1/messages', {
    method: 'POST',
    headers: { 'x-api-key': env.ANTHROPIC_API_KEY, 'anthropic-version': '2023-06-01', 'content-type': 'application/json' },
    // Thinking off + low effort: short JSON reply, no billed thinking tokens.
    body: JSON.stringify({ model: env.MODEL || 'claude-haiku-5-5', max_tokens: 160, thinking: { type: 'disabled' }, output_config: { effort: 'low' }, messages: [{ role: 'user', content: prompt }] }),
  });
  if (!r.ok) { console.error('anthropic', r.status, await r.text()); return json({ error: 'upstream_' + r.status }, 502); }
  const d = await r.json();
  const t = (d.content || []).filter(c => c.type === 'text').map(c => c.text).join('');
  let out;
  try { out = JSON.parse(t.slice(t.indexOf('{'), t.lastIndexOf('}') + 1)); } catch { console.error('unparseable reply', JSON.stringify(d).slice(0, 500)); return json({ error: 'bad_reply' }, 502); }
  const res = { valid: !!out.valid, name: String(out.name || answer).slice(0, 60), tier: Math.min(5, Math.max(1, parseInt(out.tier) || 2)) };
  if (verdicts) ctx.waitUntil(verdicts.fetch('https://do/put', { method: 'POST', body: JSON.stringify({ k: vKey, res }) }).catch(e => console.error('verdict save', e)));
  return json(res);
}

function triviaPrompt(q, known, v, field) {
  const med = field === 'med', hr = field === 'hr', cosmo = field === 'cosmo';
  return `You are a fair judge for a ${med ? 'medical and emergency services (EMS, fire, nursing, pharmacy)' : hr ? 'human resources (HR)' : cosmo ? 'cosmetology (hair)' : 'engineering'} trivia word game (like Krillion). The player types one answer; rarer valid answers score more. The list below is only a sample: many correct answers are missing from it, and your job is to catch those.
Prompt: "${q}"
Answers on the list, with rarity tier (1 = what most people would say, 5 = deep cut only an expert would know): ${known}
Player's answer: "${v}"
Accept the answer if a knowledgeable ${med ? 'instructor' : hr ? 'HR professional' : cosmo ? 'licensed cosmetologist' : 'engineering professor'} grading this quiz would mark it correct. That includes:
- the same thing as a listed answer in other words (synonym, abbreviation, plural, misspelling, lay or technical name, or a description of the same finding, e.g. "high SpO2" for "falsely normal pulse ox" in carbon monoxide poisoning): use that listed answer's exact name and tier;
- any other real example of what the prompt asks, even if it is broad, plain-language or only partly specific (accept those at tier 1-2);
- reasonable readings of the prompt, and answers that fit it even if they overlap a neighboring topic.
Reject only if it is wrong, not an example of what the prompt asks, nonsense, a joke, or a word so generic it names nothing in particular (e.g. "part", "thing", "metal", "machine", or "string" for a part of a parachute system and "wheel" for a part of a water treatment plant). When you are unsure but it is plausibly correct, accept it at tier 1-2.
Tiers for new answers: 1-2 for common or plain-language answers, 3 for solid specific answers, 4-5 only for precise technical terms a working ${med ? 'clinician or responder' : hr ? 'HR professional' : cosmo ? 'stylist' : 'engineer'} would know.
Reply with only JSON, reason first: {"reason": "under 12 words", "valid": true or false, "name": "short name", "tier": 1-5}`;
}

function scenarioPrompt(scen, q, known, v) {
  return `You grade answers in an EMT scenario quiz. Score how close the player's answer is to the BEST answer, the way an EMT instructor would grade it under standard EMT-Basic training.
Scenario: "${scen}"
Question: "${q}"
Graded answers (5 = best answer, lower = less ideal): ${known}
Player's answer: "${v}"
If it means the same as a listed answer, use that answer's exact name and grade. Otherwise grade it: 5 = equivalent to the best answer; 4 = correct and nearly as good; 3 = reasonable but not the priority; 2 = partly relevant; 1 = barely relevant. Mark it invalid if it is wrong, harmful, or nonsense. Accept misspellings and abbreviations.
Reply with only JSON: {"valid": true or false, "name": "short name", "tier": 1-5}`;
}

// ---------- shared gate for play endpoints ----------
async function gate(req, env) {
  if (!countryOk(req, env)) return json({ error: 'region' }, 403);
  if (!(await validSession(req, env))) return json({ error: 'no_session' }, 401);
  if (env.PLAY_RL) {
    const { success } = await env.PLAY_RL.limit({ key: req.headers.get('cf-connecting-ip') || 'unknown' });
    if (!success) return json({ error: 'rate_limited' }, 429);
  }
  return null;
}
const dayOk = d => typeof d === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(d) && Math.abs(Date.parse(d + 'T12:00:00Z') - Date.now()) < 40 * 3600e3;
const subOk = s => s === 'eng' || s === 'med';
const boardStub = (env, day, sub) => env.BOARD.get(env.BOARD.idFromName(day + '|' + sub));
const ipHash = async (req, env) => (await hmac(env.SESSION_SECRET, 'ip|' + (req.headers.get('cf-connecting-ip') || ''))).slice(0, 12);

// ---------- daily board ----------
async function board(url, env) {
  const day = url.searchParams.get('day'), sub = url.searchParams.get('sub');
  if (!dayOk(day) || !subOk(sub)) return json({ error: 'bad_request' }, 400);
  return boardStub(env, day, sub).fetch('https://do/get');
}
async function score(req, env) {
  const g = await gate(req, env); if (g) return g;
  const b = await req.json().catch(() => null);
  if (!b || !dayOk(b.day) || !subOk(b.sub)) return json({ error: 'bad_request' }, 400);
  const sc = Number(b.score), lv = Math.max(0, Math.min(99, parseInt(b.leaves) || 0)), rid = String(b.rid || '');
  if (!Number.isInteger(sc) || sc < 0 || sc > 700 || sc % 5 || !/^[a-z0-9]{8,24}$/.test(rid)) return json({ error: 'bad_request' }, 400);
  return boardStub(env, b.day, b.sub).fetch('https://do/submit', { method: 'POST', body: JSON.stringify({ score: sc, leaves: lv, rid, ip: await ipHash(req, env) }) });
}
async function setName(req, env) {
  const g = await gate(req, env); if (g) return g;
  const b = await req.json().catch(() => null);
  if (!b || !dayOk(b.day) || !subOk(b.sub)) return json({ error: 'bad_request' }, 400);
  const name = cleanName(b.name);
  if (!name) return json({ error: 'bad_name' }, 400);
  return boardStub(env, b.day, b.sub).fetch('https://do/name', { method: 'POST', body: JSON.stringify({ rid: String(b.rid || ''), name, ip: await ipHash(req, env) }) });
}
const cleanName = n => String(n || '').replace(/[^\p{L}\p{N} ._\-']/gu, '').replace(/\s+/g, ' ').trim().slice(0, 16);

export class Board extends DurableObject {
  async load() {
    if (!this.s) this.s = (await this.ctx.storage.get('s')) || { hist: Array(141).fill(0), n: 0, top: [], ips: {} };
    return this.s;
  }
  view(s) { return { n: s.n, hist: s.hist, top: s.top.map(t => ({ name: t.name || '', score: t.score, k: t.k })) }; }
  async fetch(req) {
    const url = new URL(req.url), s = await this.load();
    if (url.pathname === '/get') return json(this.view(s));
    const b = await req.json();
    if (url.pathname === '/submit') {
      const prev = await this.ctx.storage.get('r:' + b.rid);
      if (prev) return json({ ...this.view(s), k: prev.k, inTop: s.top.some(t => t.k === prev.k), dup: true });
      if ((s.ips[b.ip] || 0) >= 5) return json({ error: 'limit' }, 429);
      s.ips[b.ip] = (s.ips[b.ip] || 0) + 1;
      s.hist[b.score / 5]++; s.n++;
      const k = crypto.randomUUID().slice(0, 8);
      let inTop = false;
      if (!b.leaves) {
        s.top.push({ k, score: b.score, name: '', ip: b.ip, t: Date.now() });
        s.top.sort((a, c) => c.score - a.score || a.t - c.t);
        s.top = s.top.slice(0, 5);
        inTop = s.top.some(t => t.k === k);
      }
      await this.ctx.storage.put('r:' + b.rid, { k, ip: b.ip });
      await this.ctx.storage.put('s', s);
      return json({ ...this.view(s), k, inTop });
    }
    if (url.pathname === '/name') {
      const rec = await this.ctx.storage.get('r:' + b.rid);
      const e = rec && rec.ip === b.ip && s.top.find(t => t.k === rec.k);
      if (!e) return json({ error: 'not_in_top' }, 400);
      e.name = b.name;
      await this.ctx.storage.put('s', s);
      return json(this.view(s));
    }
    return json({ error: 'not_found' }, 404);
  }
}

// ---------- 1v1 rooms ----------
const CODE_CH = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';
async function newRoom(req, env) {
  const g = await gate(req, env); if (g) return g;
  const r = crypto.getRandomValues(new Uint8Array(6));
  const code = [...r].map(x => CODE_CH[x % CODE_CH.length]).join('');
  return json({ code, ticket: await roomTicket(env, code) });
}
async function joinRoom(req, env) {
  const g = await gate(req, env); if (g) return g;
  const { code } = await req.json().catch(() => ({}));
  if (!/^[A-Z2-9]{6}$/.test(String(code))) return json({ error: 'bad_code' }, 400);
  const ex = await env.ROOMS.get(env.ROOMS.idFromName(code)).fetch('https://do/exists').then(r => r.json()).catch(() => ({}));
  if (!ex.exists) return json({ error: 'no_such_room' }, 404);
  return json({ ticket: await roomTicket(env, code) });
}
// The socket carries a signed room ticket (got over a normal session-checked fetch),
// so it doesn't depend on cookies or the IP staying identical across HTTP/3 vs WebSocket.
const TICKET_HOURS = 6;
async function roomTicket(env, code) {
  const exp = String(Date.now() + TICKET_HOURS * 3600e3);
  return exp + '.' + (await hmac(env.SESSION_SECRET, 'room|' + code + '|' + exp)).slice(0, 24);
}
async function ticketOk(env, code, t) {
  const [exp, sig] = String(t || '').split('.');
  if (!exp || !sig || Date.now() > Number(exp)) return false;
  return sig === (await hmac(env.SESSION_SECRET, 'room|' + code + '|' + exp)).slice(0, 24);
}
async function roomPoll(req, env, code, url) {
  if (!countryOk(req, env)) return json({ error: 'region' }, 403);
  if (!(await ticketOk(env, code, url.searchParams.get('t')))) return json({ error: 'bad_ticket' }, 401);
  return env.ROOMS.get(env.ROOMS.idFromName(code)).fetch(req);
}
async function roomSocket(req, env, code, url) {
  if (!countryOk(req, env)) return json({ error: 'region' }, 403);
  if (!(await ticketOk(env, code, url.searchParams.get('t')))) return json({ error: 'bad_ticket' }, 401);
  const up = (req.headers.get('upgrade') || '').toLowerCase();
  console.log('room socket', code, 'upgrade=' + (up || 'none'), 'proto=' + (req.cf?.httpProtocol || '?'));
  if (up !== 'websocket') return json({ error: 'expected_websocket' }, 426);
  try {
    const r = await env.ROOMS.get(env.ROOMS.idFromName(code)).fetch(req);
    if (r.status !== 101) console.error('room DO returned', r.status);
    return r;
  } catch (e) { console.error('room DO error', e && e.stack || e); return json({ error: 'room_error' }, 500); }
}

const MAX_PLAYERS = 4;
export class Room extends DurableObject {
  async st() {
    if (!this.s) this.s = (await this.ctx.storage.get('s')) || { players: {}, host: null, phase: 'lobby', game: null, round: 0 };
    this.s.ev = this.s.ev || []; this.s.seq = this.s.seq || 0;
    this.seen = this.seen || {};
    return this.s;
  }
  async save() { await this.ctx.storage.put('s', this.s); }
  async fetch(req) {
    const s = await this.st();
    if (new URL(req.url).pathname === '/exists') return json({ exists: Object.keys(s.players).length > 0 });
    // HTTP polling fallback for browsers/networks that block WebSockets.
    if (new URL(req.url).pathname.endsWith('/poll')) {
      const b = await req.json().catch(() => null);
      const id = String(b?.id || '').replace(/[^a-z0-9]/g, '').slice(0, 24);
      if (!id) return json({ error: 'bad_request' }, 400);
      const fresh = !this.online().has(id);
      if (fresh && this.online().size >= MAX_PLAYERS) return json({ error: 'room_full' }, 403);
      this.seen[id] = Date.now();
      for (const m of (Array.isArray(b.msgs) ? b.msgs.slice(0, 20) : [])) await this.handle(id, m, null);
      if (fresh) { this.fixHost(); this.bcast(this.state()); }
      const since = parseInt(b.since) || 0;
      return json({ seq: s.seq, events: s.ev.filter(e => e.n > since), state: this.state() });
    }
    if (this.ctx.getWebSockets().length >= MAX_PLAYERS) return json({ error: 'room_full' }, 403);
    const pair = new WebSocketPair();
    this.ctx.acceptWebSocket(pair[1]);
    return new Response(null, { status: 101, webSocket: pair[0] });
  }
  online() {
    const on = new Set(this.ctx.getWebSockets().map(w => (w.deserializeAttachment() || {}).id).filter(Boolean));
    const now = Date.now();
    for (const [id, t] of Object.entries(this.seen || {})) if (now - t < 7000) on.add(id);
    return on;
  }
  fixHost() { const on = this.online(); if (!this.s.host || !on.has(this.s.host)) this.s.host = [...on][0] || null; }
  state() {
    const on = this.online(), s = this.s;
    return { t: 'state', host: s.host, pick: s.pick || '', phase: s.phase, round: s.round, game: s.game, players: Object.entries(s.players).map(([id, p]) => ({ id, ...p, on: on.has(id) })) };
  }
  // Push to sockets; one-off events (go/left) are also logged for polling clients.
  bcast(o) {
    if (o.t !== 'state') { this.s.ev.push({ ...o, n: ++this.s.seq }); this.s.ev = this.s.ev.slice(-30); }
    const m = JSON.stringify(o); for (const w of this.ctx.getWebSockets()) { try { w.send(m); } catch {} }
  }
  async webSocketMessage(ws, raw) {
    await this.st();
    if (typeof raw !== 'string' || raw.length > 4000) return;
    let m; try { m = JSON.parse(raw); } catch { return; }
    await this.handle((ws.deserializeAttachment() || {}).id, m, ws);
  }
  async handle(me, m, ws) {
    const s = this.s;
    if (!m || typeof m !== 'object') return;
    if (m.t === 'hello') {
      const id = ws ? String(m.id || '').replace(/[^a-z0-9]/g, '').slice(0, 24) : me;
      if (!id) return;
      if (!s.players[id]) {
        if (Object.keys(s.players).length >= 8) { if (ws) ws.close(4001, 'full'); return; }
        s.players[id] = { name: cleanName(m.name) || 'Player', score: 0, i: 0, leaves: 0, done: false, inRound: false };
      } else s.players[id].name = cleanName(m.name) || s.players[id].name;
      if (ws) ws.serializeAttachment({ id });
      this.fixHost();
      await this.save(); this.bcast(this.state()); return;
    }
    if (!me || !s.players[me]) return;
    const p = s.players[me];
    if (m.t === 'start' && me === s.host) {
      const keys = Array.isArray(m.keys) ? m.keys.slice(0, 7).map(k => String(k).slice(0, 16)) : [];
      if (keys.length !== 7 || this.online().size < 2 || s.phase === 'play') return;
      s.round++; s.phase = 'play';
      s.game = { keys, sub: m.sub === 'med' ? 'med' : 'eng', grp: String(m.grp || '').slice(0, 8), label: String(m.label || '').slice(0, 40), round: s.round };
      const on = this.online();
      for (const [id, q] of Object.entries(s.players)) Object.assign(q, { score: 0, i: 0, leaves: 0, done: false, inRound: on.has(id) });
      this.bcast({ t: 'go', game: s.game }); await this.save(); this.bcast(this.state()); return;
    }
    if (m.t === 'pick' && me === s.host) { s.pick = String(m.label || '').slice(0, 48); await this.save(); this.bcast(this.state()); return; }
    if (m.t === 'prog' && s.phase === 'play' && p.inRound) {
      p.score = Math.max(0, Math.min(700, parseInt(m.score) || 0)); p.i = Math.max(0, Math.min(7, parseInt(m.i) || 0)); p.done = !!m.done;
      if (Object.values(s.players).filter(q => q.inRound).every(q => q.done)) s.phase = 'lobby';
      await this.save(); this.bcast(this.state()); return;
    }
    if (m.t === 'leave' && s.phase === 'play' && p.inRound) {
      p.leaves = Math.min(99, p.leaves + 1);
      this.bcast({ t: 'left', id: me, name: p.name, n: p.leaves }); await this.save(); this.bcast(this.state()); return;
    }
  }
  async webSocketClose(ws) {
    const s = await this.st();
    const id = (ws.deserializeAttachment() || {}).id;
    try { ws.close(1000); } catch {}
    const on = this.online(); on.delete(id);
    if (s.host === id) s.host = [...on][0] || null;
    if (s.phase === 'play' && Object.entries(s.players).filter(([k, q]) => q.inRound && on.has(k)).every(([, q]) => q.done)) s.phase = 'lobby';
    await this.save(); this.bcast(this.state());
  }
  async webSocketError(ws) { return this.webSocketClose(ws); }
}

// ---------- saved Claude verdicts ----------
export class Verdicts extends DurableObject {
  constructor(ctx, env) {
    super(ctx, env);
    ctx.storage.sql.exec('CREATE TABLE IF NOT EXISTS v (k TEXT PRIMARY KEY, valid INTEGER, name TEXT, tier INTEGER, t INTEGER)');
  }
  async fetch(req) {
    const b = await req.json();
    const k = String(b.k || '').slice(0, 1200);
    if (new URL(req.url).pathname === '/get') {
      const row = this.ctx.storage.sql.exec('SELECT valid, name, tier FROM v WHERE k = ?', k).toArray()[0];
      return json(row ? { found: true, res: { valid: !!row.valid, name: row.name, tier: row.tier } } : { found: false });
    }
    const res = b.res || {};
    this.ctx.storage.sql.exec('INSERT OR REPLACE INTO v (k, valid, name, tier, t) VALUES (?, ?, ?, ?, ?)', k, res.valid ? 1 : 0, String(res.name || '').slice(0, 60), parseInt(res.tier) || 2, Date.now());
    return json({ ok: true });
  }
}
