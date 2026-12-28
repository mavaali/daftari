# Your first answer with Daftari

How does Helios bill us? Can we predict next month's spend?

A fresh vault contains enough evidence for one answer. In the next five minutes,
you'll find the source, check the unanswered question, and give a second agent
something useful to read.

[Watch the 46-second walkthrough](../site/media/helios.mp4) ·
[Read the transcript](walkthroughs.md#your-first-vault) ·
[Try Berlin Bureau without installing](https://daftari.dev/berlin.html)

## 1. Create a practice vault

You'll need Node.js 20.9 or newer, npm with `npx`, and Git. Run this in a
terminal from a directory where you want to keep the practice files.

```bash
npx daftari --init ./my-vault
```

Use a new or empty folder. Already have notes? Start with
[adopting a vault](adoption.md) instead. First use can take longer while npm
installs the package and the local embedding model downloads.

Look for **3 markdown documents** in the output. Copy the absolute path after
`Scaffolded a new Daftari vault at`. Open that folder in any text editor.

```text
my-vault/
  pricing/helios-consumption-pricing.md
  competitive-intel/aurora-pipelines-overview.md
  moonshot/zero-config-ingestion.md
  _drafts/
  .daftari/config.yaml
  .daftari/index.db
```

The three products are fictional. The Markdown files hold the knowledge.
Daftari initializes a local Git history and builds a disposable SQLite search
index. Running `--init` without a path uses `./daftari-vault`.

## 2. Connect one client

Choose one setup below. Replace `/absolute/path/to/my-vault` with the path
from step 1. Let the client launch Daftari over standard input and output
(stdio). Running a second stdio server can interrupt the first.

These examples give you the `admin` role **in the practice vault** so you
can try promotion. For a shared vault, use a role with just the permissions
you need. The [access guide](deployment.md#configure-roles) explains why.

### Claude Desktop

Open [Claude Desktop's configuration](https://modelcontextprotocol.io/docs/develop/connect-local-servers).
On macOS the file is `~/Library/Application Support/Claude/claude_desktop_config.json`.
On Windows use `%APPDATA%\Claude\claude_desktop_config.json`. Merge the
`daftari` entry into any existing `mcpServers` object. Escape Windows
backslashes in JSON, for example `C:\\Users\\me\\my-vault`.

```json
{
  "mcpServers": {
    "daftari": {
      "command": "npx",
      "args": [
        "-y", "daftari@latest", "--vault", "/absolute/path/to/my-vault",
        "--user", "me", "--role", "admin"
      ]
    }
  }
}
```

### Codex

Add this server to [Codex's MCP configuration](https://developers.openai.com/codex/mcp/)
in `~/.codex/config.toml`. If the table already exists, edit it in place.

```toml
[mcp_servers.daftari]
command = "npx"
args = [
  "-y", "daftari@latest", "--vault", "/absolute/path/to/my-vault",
  "--user", "me", "--role", "admin"
]
```

### Check the connection

Restart the client. Look for `vault_search` and `vault_read` in its tool list.
A separate [plugin install](agent-plugin.md) can start with an empty vault.
Use the folder created in step 1 for this exercise.

## 3. Find the answer and the gap

Ask your agent this question.

> Search my Daftari vault for Helios. Read the pricing note and cite its path.
> How are we billed? Can we forecast next month's spend for a spiky workload?
> Tell me what the note leaves open.

Your agent should make the following two MCP calls. The first line of each
block names the tool. The JSON below it is the input. These are **not shell
commands**.

```jsonc
// vault_search
{ "query": "Helios" }
```

```jsonc
// vault_read
{ "path": "pricing/helios-consumption-pricing.md" }
```

Search rank can change as the vault grows. A retired note can rank first.
Check the path and status, then open the same file in your editor.

### Inspect the pricing note

You can check the two questions before installing Daftari. Here’s the
Markdown body of `pricing/helios-consumption-pricing.md` from a new vault.

```markdown
# Helios Consumption Pricing (Compute Credit Model)

Helios is a fictional platform used here as an example. It bills in compute
credits — a normalized compute-hour unit whose rate varies by workload tier.

## Questions Answered
- What is the unit of consumption billing?

## Questions Raised
- How predictable is monthly spend for spiky, agent-driven workloads?
```

The YAML above this text records the note’s status, confidence and
review interval. Compare the agent’s answer with those fields and the body.

| Check | What the file supports |
| --- | --- |
| Billing unit | Helios bills in compute credits. The rate varies by workload tier. |
| Standing | The pricing note is `canonical` with `high` confidence and a 45-day review interval. |
| Forecast | **Still open.** The note asks about spiky workloads under “Questions Raised”. It gives no monthly estimate. |

A confident description of the billing unit is compatible with an unanswered
forecast. A dollar amount here would be invented.

## 4. Save a draft

Give the next reader a short billing note that points back to the evidence.

> Write a low-confidence draft at pricing/helios-billing-check.md. Explain
> the billing unit, cite the source file, and leave the forecast open.

```jsonc
// vault_write
{
  "path": "pricing/helios-billing-check.md",
  "agent": "agent:practice",
  "frontmatter": {
    "title": "Helios billing check",
    "domain": "accumulation",
    "collection": "pricing",
    "status": "draft",
    "confidence": "low",
    "created": "2026-05-17",
    "provenance": "synthesized",
    "sources": ["pricing/helios-consumption-pricing.md"],
    "questions_answered": ["How does Helios bill us?"],
    "questions_raised": ["What usage should we budget for next month?"]
  },
  "body": "# Helios billing check\n\n[Helios pricing](helios-consumption-pricing.md) bills in compute credits at a rate that varies by workload tier. We still need a workload trace to forecast usage.\n"
}
```

The date belongs to the fictional example. For your own work use the actual
creation date. Daftari stamps `updated` and `updated_by`. Check the new file
on disk, the validation report and the write result's `committed` and
`indexUpdated` fields. A missing commit or index update needs attention even
when the file is present.

## 5. Review, promote and retire

Run the linter. It reports issues across the vault, so a finding may concern
another file. The default report summarizes each check. Page through the findings
with `limit` and `offset`. For just one check, pass `{ "filter": "oldDrafts" }`.

```jsonc
// vault_lint
{}
```

Read the draft and its source side by side. The billing sentence is supported.
The budget question remains open. In this practice vault, promote **only the
note you just checked**.

```jsonc
// vault_promote
{ "path": "pricing/helios-billing-check.md", "agent": "agent:practice" }
```

Promotion requires a draft with valid frontmatter and explicit confidence.
Your role needs both `promote: true` and write access to `pricing` for this
example. The note becomes `canonical`. Its confidence stays `low` until
someone changes it separately. The promotion grant also covers
changes into and out of canonical status through writes, merges and other
lifecycle tools. For a ratified action, the ratifier needs the grant.

Now retire the practice note. There is no successor, so omit `superseded_by`.
The original pricing file stays untouched.

```jsonc
// vault_deprecate
{
  "path": "pricing/helios-billing-check.md",
  "reason": "Practice exercise finished. Use the original Helios pricing note.",
  "agent": "agent:practice"
}
```

## 6. Check the history

```jsonc
// vault_provenance
{ "filePath": "pricing/helios-billing-check.md" }
```

Look for a creation, promotion and deprecation on the **same path**. The
retired file is still readable. The provenance entries show how it got there.

## If the result looks wrong

| Symptom | Check |
| --- | --- |
| No Helios results | Open the path from step 1. Confirm the pricing file exists and that the client points to the same folder. |
| The server waits silently in a terminal | A stdio server waits for an MCP client. Stop the manual process and let the configured client launch it. |
| A tool is missing | Check the vault's `tools.tier` and any exclusions. The full walkthrough needs `standard` or `full`. |
| Access denied | Check the role spelling and collection grants. Omitted `--role` uses the stdio `default_role`, which is `admin` in a new practice vault. An unknown role or no configured fallback gives guest access with no permissions. |
| The index is out of date | Close the client first. Rebuild with the command below, then reconnect. |

```bash
npx daftari --vault ./my-vault --reindex
```

## Next

- [Work through an actual forecast](worked-example.md) with two new observations.
- [Read two conflicting reports](../examples/berlin-bureau/README.md) and decide which conclusion you can defend.
- [Act on a lint finding](curation-workflow.md) or [search custom fields](schema-extensions.md#structured-search-with-indexed_fields).
