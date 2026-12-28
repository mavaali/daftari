# Play Berlin Bureau

A courier is waiting for your decision. Two witnesses give different
locations. Which account can you back up with independent evidence?

[Try the four-file briefing in your browser](https://daftari.dev/berlin.html)
if you have a minute. The two longer games here use separate vaults, real
Daftari tools and a game master who scores your reasoning.

| Choose a case | Your assignment | What to hand in |
| --- | --- | --- |
| 00 · The Dead Drop | Pick tonight’s drop site from three possibilities. | A site, two independent observations and an explanation for the conflicting report. |
| 01 · Hollow King | Find the penetration at Berlin Station. | Who, how and what was compromised. Cite the reports behind each conclusion. |

## Bring a case to your client

From the root of a [Daftari checkout](https://github.com/mavaali/daftari), use
Node.js 20.9 or newer and npm. Install and build once.

```bash
npm ci
npm run build
```

Choose **one** command. For a first investigation, play The Dead Drop.

```bash
node examples/berlin-bureau-game/cases/case-00-vault/seed.mjs
```

For the longer investigation, play Hollow King.

```bash
node examples/berlin-bureau-game/cases/case-01-vault/seed.mjs
```

The seed prints a temporary vault path, the document count, one unresolved
tension and an MCP configuration. Expect **3 documents** for The Dead Drop
and **26** for Hollow King. Save the printed path. For a persistent copy,
pass a new or empty directory as the last argument. Never use your personal
vault for a game.

- **Claude Desktop** — merge the printed `berlin-game` entry into
  `mcpServers` in your [client configuration](../../docs/getting-started.md#claude-desktop).
- **Codex** — add the following table to `~/.codex/config.toml`. Use the
  absolute command and paths from your seed output.

```toml
[mcp_servers.berlin-game]
command = "/absolute/path/to/node"
args = ["/absolute/path/to/daftari/dist/cli.js", "--vault", "/absolute/path/to/seeded-case", "--user", "player", "--role", "player"]
```

Restart the client. Let it launch the server. The `player` role reads the
case and writes notes in `_notes`. The seeded case uses the same name
for both games, so replace the server entry when switching cases.

## Start the investigation

Give the game master access to [the GM instructions](gm-skill.md) and the
matching key in the checkout. The player only needs the seeded folder.
For a solo session, a local agent with access to the checkout and the
`berlin-game` server can host the game. Start a fresh conversation and
send the prompt for your case.

**The Dead Drop**

> Run Case 00 from examples/berlin-bureau-game. Use gm-skill.md for the
> rules of play. Brief me on the drop site decision. Skip the Hollow King
> briefing. Let me investigate the three reports using the berlin-game
> tools. Use cases/case-00-solution.key.yaml privately to score my final
> decision. Don't give hints from the key.

**Hollow King**

> Run Case 01 from examples/berlin-bureau-game using gm-skill.md. Brief
> me as the duty analyst. Let me investigate using the berlin-game tools.
> Use cases/case-01-solution.key.yaml privately for scoring. Keep your
> conclusions to yourself until I submit my answer.

Start by checking the live disagreement. Ask your agent to run the call
below and read both paths. If you see an unrelated issue, check that your
client opened the right vault with `--role player`.

```jsonc
// vault_tension_triage
{}
```

Try asking, “Which reports mention this source? Show me each observation,
its date and its grade. I'll decide what they mean.” Use `vault_search`
to find candidates and `vault_read` to check the complete reports. Keep
track of who saw something first and who merely repeated it.

When you commit, name the decision, cite the evidence and say what
remains uncertain. Ask the GM which action changed your score. To replay,
seed a fresh directory, update the client path and restart the client.

## Host or write a case

The [web app](app/README.md) also runs Hollow King using a copy of the
evidence in the GM prompt. The local game above uses a live MCP server.

The author pack includes worked answers. Keep it outside the player vault.
The local seed copies selected case collections, fills in required filing
metadata and records the initial tension. `confidence` defaults to `medium`
when absent. Check `raw.source_reliability` for each original grade.
The opening disagreement already exists. `vault_tension_log` would add a
new entry.

1. Follow the [case framework](framework.md) to write the ground truth,
   clues and scoring rubric. Keep the solution key in the parent directory.
2. From `examples/berlin-bureau-game/`, run
   `uv run --with pyyaml python case_lint.py cases/case-00-dead-drop.case.yaml`
   or substitute your case file.
3. Read the player copy. Remove commentary that explains the answer or
   announces which reports share a source. The linter checks structure.
   It cannot catch prose that gives the puzzle away.
4. Playtest twice. Compare a snap judgment with a decision backed by
   independent evidence. Check that the scoring key rewards the difference.
