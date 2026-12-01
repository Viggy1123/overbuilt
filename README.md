# Overbuilt / Code Blue

A Krillion-style daily word game in a pixel-art city.

- **Overbuilt** — engineering prompts (Daily, Unlimited, My discipline: Mechanical, Civil, Electrical, Computer, Software, Aerospace, Chemical)
- **Code Blue** — EMT edition (Daily, Unlimited, Scenarios)

Rarer correct answers score higher. The whole game is a single file: `public/index.html`.

## Deploy

Cloudflare Workers Builds is connected to this repo: every push to `main` runs `npx wrangler deploy`,
which uploads `public/` as static assets (see `wrangler.jsonc`). No build step.

## Claude judge on your own domain

Unlisted answers are checked by Claude through `src/worker.js` (`/api/judge`). It stays **off**
until these are set in Cloudflare → Workers & Pages → `overbuilt` → Settings → Variables and Secrets
(add each as type **Secret**):

| Name | Where it comes from |
|---|---|
| `ANTHROPIC_API_KEY` | console.anthropic.com → API Keys |
| `TURNSTILE_SITE_KEY` | Cloudflare → Turnstile → your widget |
| `TURNSTILE_SECRET` | Cloudflare → Turnstile → your widget |
| `SESSION_SECRET` | any long random string |

Abuse protection:
- **Spend limit** — set a monthly limit in console.anthropic.com → Settings → Limits. Hard ceiling.
- **Turnstile** bot check once per visit → signed, IP-bound session cookie (3 h).
- **Rate limit** — 20 checks/minute per IP (`ratelimits` in `wrangler.jsonc`).
- **Country allowlist** — `ALLOWED_COUNTRIES` in `wrangler.jsonc` (default `US`; empty = everyone).
- Only questions that exist in `public/index.html` are accepted; the prompt is built server-side;
  answers are capped at 80 characters and Claude's reply at 60 tokens; repeat answers are cached.

## 1v1, daily curve and top 5

These run on two Durable Objects (`Board`, `Room`) declared in `wrangler.jsonc`; deploys create them automatically, no extra setup. They reuse the Turnstile session, so they only work when the Claude judge secrets above are set.

- **1v1**: title screen → "1v1 a friend" → send the link. The host's selected subject/mode is what gets played. Rivals show on their own lift, and a ⚠ marks anyone who leaves the tab or app during a prompt.
- **Daily curve + top 5**: daily scores are sent at the end of a run. Runs where the player left the app during a prompt count toward the curve but can't make the top 5. Max 5 daily submissions per IP per subject.
