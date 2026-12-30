# Daftari documentation

**Have a minute?** [Investigate the Berlin Bureau case](https://daftari.dev/berlin.html)
in the browser. Two reports disagree. Decide what to tell the station chief.

**Have five?** [Create a practice vault](getting-started.md), then see
[what a second agent learns](worked-example.md) from two saved measurements.

## Watch or investigate

| Question | Try it | Watch it |
| --- | --- | --- |
| Can AMBER cross tonight? | [Read the four files and run the vault](../examples/berlin-bureau/README.md) | [Berlin Bureau · 0:46](../site/media/berlin.mp4) |
| Can we forecast next month's spend? | [Connect your first client](getting-started.md#2-connect-one-client) | [First vault · 0:46](../site/media/helios.mp4) |

Both videos have [captions and full text transcripts](walkthroughs.md).
To keep playing after Berlin, [try a game-master case](../examples/berlin-bureau-game/README.md).

**Try a team decision.** A customer wants to return a device on day 21. The
policy says 30 days. Operations says 14. [What can you promise?](team-decision.md)

## Start using Daftari

| Task | Guide |
|---|---|
| Create a vault, connect a client, and complete the document lifecycle | [Getting started](getting-started.md) |
| See one answer compound across three writes | [Worked example](worked-example.md) |
| Search the team vault and submit a position from Obsidian Desktop | [Daftari for Obsidian](../integrations/obsidian/README.md) |
| Adopt an Obsidian vault or existing markdown wiki | [Adopting existing notes](adoption.md) |
| Add project-specific frontmatter safely | [Schema extensions](schema-extensions.md) |

## Curate and operate a vault

| Task | Guide |
|---|---|
| Act on lint findings and unresolved tensions | [Curation workflow](curation-workflow.md) |
| Run sleep, court, interview, archaeology, witness, viewer, and audit workflows | [Operator workflows](operator-workflows.md) |
| Configure roles, HTTP serving, federation, process ownership, and backups | [Deployment and access](deployment.md) |
| Turn Google Docs, Notion or Microsoft 365 content into staged proposals | [Source integrations](integrations.md) |
| Use Daftari as a Claude Code, Cowork, ChatGPT, or Codex plugin | [Agent plugin](agent-plugin.md) |
| Use the multi-vault MCP router | [Multi-vault how-to](multi-vault-howto.md) |
| Remove sensitive material from files and Git history | [Erasure protocol](erasure-protocol.md) |

## Understand the system

| Question | Guide |
|---|---|
| Why does Daftari hold contradictions open? | [Manifesto](manifesto.md) |
| How do storage, access, writes, and curation fit together? | [Architecture](architecture.md) |
| What fields can a document declare? | [File format](file-format.md) |
| How does Daftari differ from adjacent memory patterns? | [Positioning](positioning-2026-07.md) |
| What does Daftari collect or transmit? | [Privacy](../PRIVACY.md) · [Distill and retention](PRIVACY.md) |

## Build and review

| Task | Guide |
|---|---|
| Review a change to Daftari | [Reviewer guide](reviewer-guide.md) |
| Inspect the latest release changes | [Changelog](../CHANGELOG.md) |

See [design records](superpowers/) for the decisions behind a feature.
To update the published guides after editing Markdown, run
`node --import tsx scripts/build-site.mjs` in a checkout with dependencies
installed. [How to preview and check the site](../scripts/README-site.md).
