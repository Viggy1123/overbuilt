# Overbuilt / Code Blue

A Krillion-style daily word game in a pixel-art city.

- **Overbuilt** — engineering prompts (Daily, Unlimited, My discipline: Mechanical, Civil, Electrical, Computer, Software, Aerospace, Chemical)
- **Code Blue** — EMT edition (Daily, Unlimited, Scenarios)

Rarer correct answers score higher. The whole game is a single file: `public/index.html`.

## Deploy

Cloudflare Workers Builds is connected to this repo: every push to `main` runs `npx wrangler deploy`,
which uploads `public/` as static assets (see `wrangler.jsonc`). No build step.
