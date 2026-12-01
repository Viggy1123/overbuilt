// Overbuilt / Code Blue — Claude judge API.
// Static game files are served from ./public; only /api/* reaches this code.
//
// Secrets (Cloudflare dashboard → Worker → Settings → Variables and Secrets):
//   ANTHROPIC_API_KEY, TURNSTILE_SITE_KEY, TURNSTILE_SECRET, SESSION_SECRET
// Plain vars (wrangler.jsonc): ALLOWED_COUNTRIES, MODEL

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

  // Shared cache so repeat answers cost nothing.
  const cacheKey = new Request('https://judge.cache/' + encodeURIComponent([q, scen, answer.toLowerCase()].join('|')));
  const hit = await caches.default.match(cacheKey);
  if (hit) return json(await hit.json());

  const prompt = scen ? scenarioPrompt(scen, q, known, answer) : triviaPrompt(q, known, answer, med);
  const r = await fetch('https://api.anthropic.com/v1/messages', {
    method: 'POST',
    headers: { 'x-api-key': env.ANTHROPIC_API_KEY, 'anthropic-version': '2023-06-01', 'content-type': 'application/json' },
    // Thinking off + low effort: short JSON reply, no billed thinking tokens.
    body: JSON.stringify({ model: env.MODEL || 'claude-haiku-5-5', max_tokens: 100, thinking: { type: 'disabled' }, output_config: { effort: 'low' }, messages: [{ role: 'user', content: prompt }] }),
  });
  if (!r.ok) { console.error('anthropic', r.status, await r.text()); return json({ error: 'upstream_' + r.status }, 502); }
  const d = await r.json();
  const t = (d.content || []).filter(c => c.type === 'text').map(c => c.text).join('');
  let out;
  try { out = JSON.parse(t.slice(t.indexOf('{'), t.lastIndexOf('}') + 1)); } catch { console.error('unparseable reply', JSON.stringify(d).slice(0, 500)); return json({ error: 'bad_reply' }, 502); }
  const res = { valid: !!out.valid, name: String(out.name || answer).slice(0, 60), tier: Math.min(5, Math.max(1, parseInt(out.tier) || 2)) };
  ctx.waitUntil(caches.default.put(cacheKey, new Response(JSON.stringify(res), { headers: { 'cache-control': 'max-age=604800' } })));
  return json(res);
}

function triviaPrompt(q, known, v, med) {
  return `You are the judge for an ${med ? 'EMT / emergency medicine' : 'engineering'} trivia word game (like Krillion). The player types one answer to a prompt. Rarer valid answers score more.
Prompt: "${q}"
Answers already on the list, with rarity tier (1 = most people think of it, 5 = deep cut): ${known}
Player's answer: "${v}"
Judge the answer against the prompt AS LITERALLY WORDED, the way a fair, knowledgeable ${med ? 'EMT instructor' : 'engineering professor'} would. The list is only a sample, so correct answers may be missing from it. Be generous with spelling, abbreviations, synonyms and phrasing, but strict about the category: the answer must genuinely be what the prompt asks for. An answer from a neighboring subject is invalid (for example, SSH is a networking protocol, so it is NOT an operating-systems term). Accept reasonable readings of the prompt. Reject answers that are clearly wrong, nonsense, a joke, or too vague.
If it is the same thing as a listed answer, use that answer's exact name and tier. Otherwise give a short name and a rarity tier calibrated against the listed answers.
Reply with only JSON: {"valid": true or false, "name": "short name", "tier": 1-5}`;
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
