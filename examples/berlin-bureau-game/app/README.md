# Berlin Bureau — hosted web app (Case 1: The Hollow King)

A self-serve, single-link way to play Case 1. Removes the human GM as the bottleneck: a player opens
the URL and plays the mole hunt against a hosted Game-Master. No accounts, no daftari install, no MCP.

## How it works

- **`app/`** — a Next.js (App Router) chat UI. The player types in plain language.
- **`app/api/gm/route.ts`** — server route that streams from OpenRouter with the GM system prompt.
  The **solution key lives here, server-side, and never reaches the browser.**
- **`lib/system-prompt.ts`** — composes the GM prompt: the GM engine (`gm-skill.md`), the full
  player-visible vault (held in context — the GM *simulates* the vault, answering searches/reads),
  and the hidden solution key for scoring.
- **`lib/game-content.generated.ts`** — GENERATED from the committed case files. Committed to git so
  Vercel builds from it directly (Vercel's root dir is `app/`, which excludes `../cases`).

The GM holds the whole vault in context rather than querying a live daftari instance — the lowest-
friction v1. If we later want the player driving *real* daftari tools, swap the in-context vault for a
hosted daftari MCP.

## Regenerate after changing the case

```bash
node scripts/build-prompt.mjs   # re-reads cases/case-01-vault + gm-skill.md + solution key
```

## Run locally

```bash
npm install
cp .env.example .env.local        # add your OPENROUTER_API_KEY
npm run dev                       # http://localhost:3000
```

## Deploy (Vercel)

- Root directory: `examples/berlin-bureau-game/app`
- Env vars: `OPENROUTER_API_KEY` (required), `OPENROUTER_MODEL` (optional; a strong model runs the GM
  better — verify a current slug at https://openrouter.ai/models).

## Before you share the link

Every message a player sends is paid for on your OpenRouter key, and the whole
case vault is sent with each one. Do these in order.

1. **Set a credit limit on the OpenRouter key.** Use a key made only for this
   app. This limit is the only hard cap on spend. When it is reached, players
   see "The Bureau is closed for the day" and nothing more is charged.
2. **Leave the request limits on.** The route limits each address per minute
   and per day, limits the instance per day, and ends a game after a fixed
   number of messages. The defaults and their variables are in `.env.example`.
   It also turns away browsers on other sites, by checking the Origin header.
   That check does nothing against a script, which can send any header.
3. **Know the kill switch.** Set `GM_DISABLED=1` in the host's environment to
   close the game at once.

The request limits are counted in each server instance's memory. A serverless
host runs several instances and restarts them, so a determined caller can
exceed them. They are there to slow abuse down, not to bound the bill. The
per-address limits also assume the host's proxy reports the caller's address
(`x-vercel-forwarded-for` or `x-real-ip`); without one, every caller shares a
single counter. For
limits that hold across instances, put the host's firewall or a shared store
in front of the route.

Provider errors, including a failure to reach the provider at all, are logged
on the server and never shown to the player.

## Caveat

A determined player can try to jailbreak the GM into leaking the solution key. For a casual adoption
demo that's acceptable — the answer isn't a secret worth hardening.
