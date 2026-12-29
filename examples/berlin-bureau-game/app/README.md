# Berlin Bureau — hosted web app (Case 1: The Hollow King)

A single-link way to play Case 1. Removes the human GM as the bottleneck: a player opens the URL,
enters an invitation code and plays the mole hunt against a hosted Game-Master. No accounts, no
daftari install, no MCP.

**The game is invitation-only.** Every turn is paid for on the operator's key, so a player needs a
code from the operator. The start screen links to where they can ask for one.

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
cp .env.example .env.local        # add your OPENROUTER_API_KEY and set GM_INVITE_CODES=dev
npm run dev                       # http://localhost:3000
```

## Deploy (Vercel)

- Root directory: `examples/berlin-bureau-game/app`
- Env vars: `OPENROUTER_API_KEY` (required), `GM_INVITE_CODES` (required for anyone to play: a
  comma-separated list, one code per person), `OPENROUTER_MODEL` (optional; a strong model runs the GM
  better — verify a current slug at https://openrouter.ai/models).

## What a game costs

The whole case vault goes to the model with every message: about 14,000 tokens
before any conversation. Estimated from that size and OpenRouter's prices on
2026-12-28, not measured from real games:

| Model | Typical turn | 25-turn game |
| --- | --- | --- |
| `anthropic/claude-sonnet-4.6` (default) | $0.065 | $1.60 |
| `anthropic/claude-sonnet-5.6` | $0.043 | $1.07 |
| `anthropic/claude-haiku-5.5` | $0.002 | $0.06 |

A turn late in a long game costs up to three times the typical figure. Cheaper
models have not been tested as game masters for this case.

## Before you share the link

1. **Use a key made only for this app and set a credit limit on it.** That limit
   is the only hard cap on spend. When it is reached, players see "The Bureau
   is closed for the day" and nothing more is charged.
2. **Hand out invitation codes.** Set `GM_INVITE_CODES` to a comma-separated
   list, one code per person. Make each one long and random (for example
   `openssl rand -hex 8`), in plain letters, digits and dashes: a short word
   can be guessed. An address that sends five wrong codes in a minute, or
   thirty in a day, is refused for the rest of that window whatever it sends.
   That lockout is per address, so it needs a host whose proxy reports the
   caller's address; without one, a single guesser locks out everybody. A request without a listed code is refused
   before anything is spent. Delete a code to withdraw it. With no codes set,
   nobody can play. `NEXT_PUBLIC_INVITE_URL` sets where the start screen's
   "Ask for a code" link goes; it defaults to a private request form.
3. **Leave the request limits on.** Each code gets 8 requests a minute and 60 a
   day (about two games), the instance serves 400 a day, and a game ends
   after 80 messages. At the default model that is roughly $4 a day per code
   and $26 a day per instance. The variables are in `.env.example`.
4. **Know the kill switch.** Set `GM_DISABLED=1` in the host's environment to
   close the game at once.

The default "Ask for a code" link opens the maintainer's private request form,
which asks for a name, an email address and how the person found Daftari.
Responses are visible only to the form's owner. **The form does not send an
email when someone asks.** Check its responses regularly, or people will ask
and hear nothing. Send each code by email to the address given.

If you run your own copy, set `NEXT_PUBLIC_INVITE_URL` to your own form or a
`mailto:` link. Otherwise requests for your game go to the maintainer.

An invitation code is a shared secret sent by the browser. Anyone a player
gives it to can play on it, and it draws on that code's daily limit.

`GM_OPEN=1` drops the invitation and lets anyone play, limited per address
instead of per code. Use it only behind a single proxy that reports the
caller's address. Behind a chain of proxies (a CDN in front of a load
balancer) the address seen is the nearest proxy's, so every player shares one
counter and a few of them can lock everyone out. The start screen still asks for a code; any text works.
In that mode the route also turns away browsers on other sites by checking the
Origin header, which does nothing against a script.

The request limits are counted in each server instance's memory. A serverless
host runs several instances and restarts them, so a determined caller can
exceed them. They are there to slow abuse down, not to bound the bill. In open
mode the per-address limits also assume the host's proxy reports the caller's
address (`x-vercel-forwarded-for` or `x-real-ip`); without one, every caller
shares a single counter.

Provider errors, including a failure to reach the provider at all, are logged
on the server and never shown to the player.

## Caveat

A determined player can try to jailbreak the GM into leaking the solution key. For a casual adoption
demo that's acceptable — the answer isn't a secret worth hardening.
