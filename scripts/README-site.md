# Maintain daftari.dev

Open [the home page](../site/index.html) directly from a checkout to preview it.
Search, the case and the video player work from local files. For a browser
preview over HTTP, run `python3 -m http.server 8000 --bind 127.0.0.1 --directory site`
and visit [localhost](http://127.0.0.1:8000/). Only the contents of `site/`
belong on the static host.

## Edit the source

| Change | Edit |
| --- | --- |
| Landing page, site header and footer | [site/index.html](../site/index.html) and [site.css](../site/assets/site.css). The case page has its own header and footer. |
| Guides and transcripts | [docs/](../docs/README.md) and the two Berlin READMEs. Add a page to `guides` in [build-site.mjs](build-site.mjs) to include it in navigation and search. |
| Atlas and Obsidian Desktop | [Team decision](../docs/team-decision.md) follows the [Atlas demo](../integrations/obsidian/test/atlas.ts). The [plugin README](../integrations/obsidian/README.md) supplies the setup guide. |
| Case, choices and responses | [berlin.html](../site/berlin.html), [berlin.js](../site/assets/berlin.js) and [berlin.css](../site/assets/berlin.css). The file links and debrief also work with scripts off. |
| Evidence, field names and role | [Bureau vault](../examples/berlin-bureau/README.md), [config](../examples/berlin-bureau/.daftari/config.yaml) and [demo.mjs](../examples/berlin-bureau/demo.mjs). The exhibit list controls publication and the download. |
| Playback, search and client settings | [site.js](../site/assets/site.js). Each film has a list of start times and destinations for the link below the player. |
| Film, poster, captions and name | [site/media/](../site/media/). Keep a matching MP4, WebP and English WebVTT per film. The standalone Urdu pronunciation is `daftari.mp3`. |
| Guide layout and code styles | [docs.css](../site/assets/docs.css). The build uses the same Markdown renderer as the local vault viewer. |

Keep the fiction separate from user data. The archive is built from an
explicit list of fictional reports, the reader configuration and a new
tension log. The game keys, author notes, indexes and local logs stay out.
The game guide links to the repository for authoring instructions.

## Regenerate and verify

Run from the repository root with Node.js 20.9 or newer. Install dependencies
once with `npm ci` in a fresh checkout.

```bash
node --import tsx scripts/build-site.mjs
node --import tsx scripts/build-site.mjs --check
```

The first command updates `site/docs/` and `site/berlin-bureau.zip`.
Keep those outputs with the source change. The second command checks the
published files, local links and anchors, transcript times, caption order
and extra generated HTML. It returns a nonzero status for stale output
and leaves the site untouched. If you remove a guide, inspect and remove
its obsolete HTML page before publishing.

To test the evidence against a built server, run these commands.

```bash
npm run build
node scripts/check-berlin.mjs
node --import tsx scripts/check-atlas.mjs
node_modules/.bin/tsx integrations/obsidian/replay.mts --check
```

The Berlin check opens the ZIP, the source demo and both games as disposable
vaults. It checks the player settings, validates each file via `vault_read`,
checks the four quotations against the source, compares the displayed
conflict with the real response and searches by grade. Initial indexing may
download the local embedding model. The check removes its temporary vaults.

The Atlas check uses the Obsidian client against a temporary demo server.
It compares the policy and objections with the guide, submits Dev’s
qualification and verifies that Sam still sees the original policy. The
separate replay checks when a change to the source affects a saved brief.
Both use fictional data and remove the temporary vaults on exit.

## Review a change

At phone and desktop widths, open a timestamp from each transcript. Check
the captions against the frame and follow the link below the video. On the
case page, read the four files, choose an answer, reset and open the original
report. Search for `vault_read` using the slash key. Enter a sample path with
a space in both setup forms and confirm the practice role is `admin` and
the case role is `reader`.

For a recut, update the [transcript](../docs/walkthroughs.md), player links,
MP4, poster and VTT together. Encode the web copy as H.264 with AAC audio,
fast start and an optional English text track. Keep the middle vowel short
in [دَفْتَری](https://www.rekhtadictionary.com/meaning-of-daftarii).
The site derives offline captions from the VTT during the build.

The [Pages workflow](../.github/workflows/pages.yml) publishes the existing
`site/` directory on changes to that path on `main`. It can also run manually.
An edit under `docs/` alone leaves the hosted pages unchanged.
