# Video walkthroughs

Each film runs for 46 seconds with English narration and captions. Pick a
timestamp on the [video page](https://daftari.dev/docs/walkthroughs.html)
to start at that scene. Follow the link under the player to try the step yourself.

[Hear the Urdu pronunciation of Daftari](../site/media/daftari.mp3) · [دَفْتَری · daftarī in Rekhta](https://www.rekhtadictionary.com/meaning-of-daftarii)

## Your first vault

[Watch the Helios walkthrough](../site/media/helios.mp4) · [Follow the written quickstart](getting-started.md)

| Time | Narration | On screen |
| --- | --- | --- |
| 0:00 | How does Helios bill us? And can we predict next month's spend? | A slip of paper carries two questions about a fictional product. |
| 0:05 | Let's ask both questions of a brand new Daftari vault. | The pricing, competitive intelligence and moonshot folders. |
| 0:10 | Run this command in your terminal. It creates three fictional examples. | `npx daftari --init ./my-vault` |
| 0:15 | Copy the full path to your vault into your client's server configuration. | The path moves into the setup form. Copy the Codex server table to `~/.codex/config.toml`. |
| 0:21 | Restart the client. It starts Daftari for you. | The client launches the MCP server for `my-vault/` over stdio. |
| 0:25 | Ask your agent to search for Helios and read the pricing note. | `vault_search` finds `pricing/helios-consumption-pricing.md`. Open it with `vault_read`. |
| 0:31 | There's our first answer. Compute credits. The rate varies by workload tier. | The billing note is canonical with high confidence. |
| 0:36 | And the forecast? Look under Questions Raised. It's still open. | The note asks how predictable monthly spend is for spiky, agent-driven workloads. |
| 0:41 | Open the Markdown file and check for yourself. | The preview switches to Markdown. Both questions appear in the file. |

## Berlin Bureau

[Watch Berlin Bureau](../site/media/berlin.mp4) · [Investigate the case](https://daftari.dev/berlin.html) · [Download the vault](../site/berlin-bureau.zip)

This fictional case turns on the difference between an order and a fact.
The score drops to a pulse when the fine print comes into view. The film
reveals the decision, so [read the four files first](../examples/berlin-bureau/README.md#read-the-file-in-order)
if you want to make the call yourself.

| Time | Narration | On screen |
| --- | --- | --- |
| 0:00 | Berlin, April 1971. Can AMBER cross tonight? | A train passes. A courier with a briefcase comes into the viewfinder. |
| 0:05 | NIGHTINGALE says our defector is genuine. Usually a reliable source. | A shutter clicks. A red pencil circles the courier. [FR-014](../examples/berlin-bureau/field-reports/fr-014-nightingale-amber-genuine.md) carries a B2 grade. |
| 0:10 | Two days later, the station chief signs a go order. | A typewriter marks 14 April 1971. The chief signs the [directive](../examples/berlin-bureau/directives/amber-exfil-go.md). |
| 0:15 | Read the small print. Planning only. | The shadow lifts. A stamp marks “PLANNING ONLY.” Execution needs a second, explicit go. |
| 0:19 | Then MAGPIE reports that AMBER may be a plant, sent to expose the crossing. | A phone dial frames a watching eye. Searchlights sweep a moving car. [FR-021](../examples/berlin-bureau/field-reports/fr-021-magpie-amber-dangle.md) is dated 15 April. |
| 0:24 | A lower grade. Would you leave that out of the briefing? | Two photos sit side by side. One carries B2, the other C3. |
| 0:29 | In Daftari, we log the disagreement as a tension. Both reports stay on file. | A red thread joins the photos. `vault_read` exposes `tension-001` under `contested[0]`. |
| 0:35 | On the eighteenth, the chief puts the operation on hold. | A barrier drops. [FR-027](../examples/berlin-bureau/field-reports/fr-027-station-chief-amber-hold.md) forbids activation. |
| 0:40 | Now we know what to do tonight. We still don't know who AMBER is. | A black strip covers the courier’s face. The question “Who is AMBER?” remains. |
