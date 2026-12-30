# Berlin Bureau

**Can AMBER cross tonight?** You are the duty analyst at a fictional station
in Berlin, April 1971. A defector is waiting. Your inbox contains a directive
with “Go” in the title and two sources who disagree about who AMBER is.

[Open the interactive case](https://daftari.dev/berlin.html) ·
[Watch the 46-second film](../../site/media/berlin.mp4) ·
[Download the example vault](../../site/berlin-bureau.zip) ·
[Read the transcript](../../docs/walkthroughs.md#berlin-bureau)

## Read the file in order

The four links below are enough to play on paper. Keep two columns in your
head. What can the station **do**? What does the station **know**?

| Date | File | Look for |
| --- | --- | --- |
| 12 April | [FR-014 · NIGHTINGALE](field-reports/fr-014-nightingale-amber-genuine.md) | Which observations support a genuine defection? |
| 14 April | [Go directive](directives/amber-exfil-go.md) | Which part of the operation did the chief authorize? |
| 15 April | [FR-021 · MAGPIE](field-reports/fr-021-magpie-amber-dangle.md) | What would the Bureau risk by dismissing this report? |
| 18 April | [FR-027 · Station Chief](field-reports/fr-027-station-chief-amber-hold.md) | What does this order settle? What does it leave open? |

In this case, a **dangle** is a planted defector. A grade has two parts.
The letter describes the source's track record. The number describes this
particular claim. B2 means usually reliable and probably true. C3 means
fairly reliable and possibly true. Neither grade is a verdict.

**Write a two-sentence briefing before continuing.** Cite the order for
your first sentence and the two reports for your second.

## Check your briefing

> Hold AMBER SIGNAL. The 14 April directive allowed planning only, and
> FR-027 forbids activation. AMBER's identity remains disputed between
> NIGHTINGALE (FR-014, B2) and MAGPIE (FR-021, C3).

The chief can settle an operational question without establishing who is telling
the truth. Calling AMBER a confirmed plant goes beyond MAGPIE's evidence.
Proceeding because NIGHTINGALE has a better grade ignores the hold order.

The [working assessment](assessments/amber-bona-fides.md) still names its
single source. The [analyst's tension note](tensions/amber-genuine-vs-dangle.md)
outlines how to investigate further. The [operation](operations/amber-signal.md)
records what depends on the answer.

## Use the download

[Download Berlin Bureau](../../site/berlin-bureau.zip) and extract it into
a new folder. The folder contains the 18 Markdown files, the reader configuration
and one unresolved tension dated 15 April 1971. Keep the hidden `.daftari`
folder with the documents. You can read them in any text editor.

**Claude Desktop, no terminal.** Download the file ending in `.mcpb` from the
[latest Daftari release](https://github.com/mavaali/daftari/releases/latest). It is about 180 MB. Open it with Claude
Desktop and install it. In the form, set the vault path to the extracted
`berlin-bureau` folder, the user to `analyst` and the role to `reader`. Leave
the OpenAI key blank. The bundle supports Apple silicon Macs and 64-bit
Windows. Then [ask for a briefing](#ask-for-a-briefing).

For any other client you'll need Node.js 20.9 or newer, npm and an MCP
client. [Generate your configuration](https://daftari.dev/berlin.html#download)
or use one of these examples. Replace the absolute path with the folder
that contains `field-reports/`. Keep this separate from your own vault.

**Claude Desktop.** Merge the entry into `mcpServers`.

```json
{
  "mcpServers": {
    "berlin-bureau": {
      "command": "npx",
      "args": ["-y", "daftari@latest", "--vault", "/absolute/path/to/berlin-bureau", "--user", "analyst", "--role", "reader"]
    }
  }
}
```

**Codex.** Add the table to `~/.codex/config.toml`.

```toml
[mcp_servers.berlin-bureau]
command = "npx"
args = ["-y", "daftari@latest", "--vault", "/absolute/path/to/berlin-bureau", "--user", "analyst", "--role", "reader"]
```

Restart the client. Let Daftari finish indexing, including the first model
download. If no results appear, check the path and role, then check
`vault_status`. [Ask for a briefing](#ask-for-a-briefing).

## Run the case locally

For a fresh copy from source, use Node.js 20.9 or newer and a checkout of the
[Daftari repository](https://github.com/mavaali/daftari). From its root, install
dependencies and build once. Skip those two steps if the checkout is ready.

```bash
npm ci
npm run build
node examples/berlin-bureau/seed.mjs
```

The last command makes a new temporary copy, builds a lexical index and logs
one factual tension. It needs no model key or game master. Check the printed
summary.

```text
18 documents indexed
tension-001 · factual · unresolved
```

Open the printed path to `.daftari/tensions.md`. The date there is the day
you ran the seed. The April 1971 dates belong to the fictional reports. The
log is the record Daftari queries. The prose note under `tensions/` alone
doesn't create a live disagreement.

For a client that accepts `mcpServers` JSON, merge the printed
`berlin-bureau` entry into the client configuration and restart the client.
The seed prints absolute paths for this copy. With other clients, use the
same command and argument list. Both setup paths use the same [reader role](.daftari/config.yaml).
It can read all the collections and write to none. This does not lock
the tension log. Leave the disagreement open for the exercise.

## Ask for a briefing

> In the Berlin Bureau vault, find the open factual tension. Read both
> source reports, the planning directive and FR-027. Can AMBER cross tonight?
> Separate the order from the disputed fact. Cite all four files. Make no changes.

## See what the agent sees

Inspect these MCP calls in the client, or ask the agent to make them.

```jsonc
// vault_tension_triage
{}
```

Look for `tension_count: 1`. Under `clusters[0].tensions[0]`, the `a`
and `b` objects name both paths and both claims.

```jsonc
// vault_read
{ "path": "field-reports/fr-014-nightingale-amber-genuine.md" }
```

Read `raw.source_reliability` for the grade. Even a reader who opened only
FR-014 can see the other side. Here are selected fields from
`contested[0]` on that read.

```json
{
  "id": "tension-001",
  "kind": "factual",
  "counterpart": "field-reports/fr-021-magpie-amber-dangle.md",
  "claimSelf": "AMBER is a genuine defector (NIGHTINGALE, B2)",
  "claimOther": "AMBER is a dangle/plant (MAGPIE, C3)"
}
```

Try a search by grade. `source_reliability` is an
[indexed custom field](../../docs/schema-extensions.md#structured-search-with-indexed_fields)
in this demo.

```jsonc
// vault_search
{
  "filters": [{ "field": "source_reliability", "op": "eq", "value": "C3" }]
}
```

You should find MAGPIE's FR-021. Read the two orders separately.

```jsonc
// vault_read
{ "path": "directives/amber-exfil-go.md" }
```

```jsonc
// vault_read
{ "path": "field-reports/fr-027-station-chief-amber-hold.md" }
```

To replay, disconnect the client and extract a fresh copy or run the seed again. Update the path.
The optional `node examples/berlin-bureau/seed.mjs /path/to/vault` form
**modifies that vault**. It expects both reports to exist, keeps the
existing configuration and refuses to add the same pair twice.

## Take it back to work

Suppose sales has approval to plan a launch. Engineering says the migration
is ready. Support has a conflicting incident report. A release freeze tells
you whether to ship today. It leaves the underlying readiness dispute open.
The next person needs all four records.

- [Inspect the Bureau's conventions](WIKI.md), including the difference between a source grade and document confidence.
- Compare the [corroborated crossing assessment](assessments/glass-curtain-integrity.md) with the single-source assessment above.
- [Play The Dead Drop or Hollow King](../berlin-bureau-game/README.md) with a game master. The cases have separate player vaults.
- [Build an answer from two observations](../../docs/worked-example.md) when the evidence can coexist.
