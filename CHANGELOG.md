# Changelog

All notable changes to this project are documented in this file.

The format is based on [Keep a Changelog](https://keepachangelog.com/en/1.1.0/),
and this project adheres to [Semantic Versioning](https://semver.org/spec/v2.0.0.html).

## [Unreleased]

### Added

- **`daftari capture` saves what ended Claude Code sessions decided as draft notes.** `capture add` queues a session file and `capture run` extracts the decisions, preferences and lasting facts into an inbox folder outside the vault. The next time the server starts over stdio with `DAFTARI_CAPTURE_DIR` set to that folder, it saves each one to `captured/` as a `draft` with `low` confidence and a link to its session. Drafts are never promoted for you. A fact already saved in the same words is skipped; one saved in different words is not. It uses the model in the vault's `distill:` block, on Ollama or with your own API key, and `max_llm_calls` limits how many parts of sessions it sends per day, not counting retries. Known secret formats are removed before the model sees the text. Nothing queues or reads a session automatically yet.

### Fixed

- **Long text sent to a local Ollama model is no longer cut off.** Ollama's default window is 4,096 tokens, and Daftari's requests could not change it, so `distill`, `consolidate` and other commands on the `ollama` transport could lose part of their input without saying so. Daftari now asks for a window that fits each request, and text that still does not fit is reported as an error. Larger windows use more memory. Requests may take up to 5 minutes (was 2); `DAFTARI_OLLAMA_TIMEOUT_MS` can shorten that. Tool-calling requests are not covered yet.

## [3.22.0] - 2026-12-31

### Added

- **`daftari consolidate --mode supersession` proposes replacements for outdated notes.** It compares each new or changed note with its 10 most similar notes and, where the newer one replaces the older, stages a `supersede` action for you to approve. Nothing is superseded without approval, and a proposal you reject is not made again. If you later correct the dates so that the other note is the newer one, the opposite proposal can be made once. It suits short, single-claim notes: a long note that is only partly out of date is left alone, and notes over 6,000 characters are skipped. Each run takes up to `--budget` notes and makes at most 10 LLM calls per note. It is not part of `--mode both`. With `shadow_mode: true` it lists what it would propose and stages nothing.

### Changed

- **`daftari consolidate` now defaults to Claude Haiku 5.5** on both the Anthropic and OpenRouter transports (was Haiku 4.5). To stay on the old model, set `DAFTARI_CONSOLIDATE_MODEL` to `claude-haiku-4-5-20251001`, or `anthropic/claude-haiku-4.5` on OpenRouter. Daftari no longer sends a temperature to Haiku 5.5, which rejects it, and a request the model declines is now reported as declined rather than as a JSON parse error. Cost estimates include Haiku 5.5; a model missing from the price table is still estimated at Haiku 4.5 rates.

### Fixed

- **The Claude Desktop bundle works with Electron 45.** The `.mcpb` had no SQLite binary for the Electron version in current Claude Desktop, so the server started but could not open its index. The bundle now uses better-sqlite3 13, whose single binary per platform works across Electron and Node versions, and every release runs a search with the packed bundle under Electron 45 before attaching it. The bundle now needs Node 22.14 or newer when it runs outside Claude Desktop. The npm package is unchanged and still supports Node 20.
- **A configured integration that was never connected says so, once** — `daftari serve` logged `integration google reconcile failed` on every poll when the provider had no authorization, with no reason, so an unfinished setup looked like an outage. It now logs once that the provider is configured but not connected and how to resolve it, and again only if a connection is later lost. Real reconcile failures now name the reason, such as `reconcile failed: discovery failed`, including for queued updates, which logged only `integration queue drain failed`. Reasons come from a fixed list and anything else logs as `unexpected error`, so provider response data still never reaches the log. A queued update for a provider that is not connected is dropped instead of failing the queue on every poll; connecting starts with a full discovery.

## [3.21.1] - 2026-12-30

### Fixed

- **Search no longer reports an outdated index as current.** A slow embedding could finish after a newer save, replace the newer entry and still leave the index marked fresh. Edits made while the first index was being built could also be missed. Daftari now starts watching before it scans, checks that each file is unchanged before saving its entry, and records the entry and its file version together. A late result can no longer bring back a deleted note or undo a newer rebuild. ([#704](https://github.com/mavaali/daftari/pull/704))
- **A staged merge that fails partway stays marked as interrupted.** If a file write or the Git commit failed, the approval could return to `pending` with some files already changed, and approving it again could be refused or create a forwarding loop. The approval now stays `applying` unless every original file is intact. ([#702](https://github.com/mavaali/daftari/pull/702), [#705](https://github.com/mavaali/daftari/pull/705))

### Changed

- **Recovering an interrupted merge is verified.** Before the first write, a staged merge records hashes of the original and intended files. `vault_ratify` with `resolve_interrupted: "landed"` now requires every file to match the intended version, and `"not-landed"` requires every original to be restored. Neither overwrites files or replays the merge. See [recovering an interrupted merge](https://github.com/mavaali/daftari/blob/v3.21.1/docs/architecture.md).
- If files keep changing through three rebuild attempts, `vault_reindex` and startup report an error and keep the last complete index. Run `vault_reindex` again once writes settle.
- An index that is missing an unreadable file is no longer reported as up to date after a restart. Daftari warns at startup and reuses the partial index until the file changes or can be read.
- Background indexing makes at most two embedding calls at a time, and searches do not wait behind them.

### Upgrade notes

- The index rebuilds once on the first start after upgrading. Cached embeddings are reused, so unchanged text is not embedded again. Moving a vault to another filesystem also triggers a rebuild.
- Merges already interrupted before this version have no recorded hashes. They can still be resolved as `"landed"` after the existing body and forwarding checks. `"not-landed"` is refused for them, because Daftari cannot verify that the originals were restored. The [architecture guide](https://github.com/mavaali/daftari/blob/v3.21.1/docs/architecture.md) covers manual recovery.

## [3.21.0] - 2026-12-28

### Added

- **Obsidian Desktop can connect to a team vault.** Search, inspect supporting sources and dissent, then preview and submit an attributed position to `daftari serve`. The server applies your role. Install the separate [Obsidian 0.1.1 ZIP](https://github.com/mavaali/daftari/releases/download/v3.21.0/daftari-obsidian-0.1.1.zip) using the [desktop setup guide](https://github.com/mavaali/daftari/blob/v3.21.0/integrations/obsidian/README.md).
- **Remote MCP clients can discover the configured OAuth issuer.** Set `server.public_base_url` alongside the OAuth settings to publish protected resource metadata and advertise it on authentication challenges. See [deployment](https://github.com/mavaali/daftari/blob/v3.21.0/docs/deployment.md#oauth-discovery-for-remote-mcp-clients).

### Fixed

- **The [Claude Desktop bundle](https://github.com/mavaali/daftari/releases/download/v3.21.0/daftari-3.21.0.mcpb) uses matching native libraries.** The packer reads SQLite and Sharp versions from the lockfile and includes SQLite builds for Node 22 (22.13 or later), Node 24, and Electron 39 through 42 on Apple silicon and Windows x64. The stdio server also starts through a symlinked installation directory.
- **POSIX restores keep literal backslashes in filenames.** A backup can contain both `notes\a.md` and `notes/a.md`. Restore keeps their contents and permissions separate. Sync stops before updating the backup if interpreting a backslash as a separator would create an ambiguous or excluded path. Windows cannot restore literal backslash names.
- **Approved objections now appear alongside direct objections.** When a reviewer approves a new position submitted through `vault_assert`, Daftari records open disagreements under the contributor's identity. Read, search and citation warnings can surface the disagreement. The existing ruling and dissent recorded at ratification stay intact. A simulation leaves the live document and tension log untouched.
- **Compiled inputs follow the revision the writer actually read.** If a policy changes between a tagged `vault_read` and a dependent write, the brief now warns about the change. A missing or ambiguous revision stays unchecked unless a subsequent change can be established. A save that reorders YAML or fills optional defaults can keep an unchanged claim compatible. A separate edit to the text or custom metadata still counts.
- **LangGraph imports reuse the original note when a title changes.** Import planning matches stored provenance and uses stable names for new notes. Conflicting destinations and ambiguous matches stop the import before writes. Root imports keep `--collection .` in the plan and stay separate from named collections. Review `--plan` before applying an import.

### Changed

- `vault_consumes` and `vault_staleness` expose the observed input revision when known. Search can return `pendingUncheckedUpstream`, and receipts can report `cites-unchecked-upstream`. Clients that enumerate flags should allow the new value.
- A live approval can return `tension_ids` or `tension_error`. On a logging error the position already landed. Inspect it and the tension log before taking further action.

### Upgrade notes

- If Git fails after an approved position reaches disk, its disagreement stays visible and the approval stays `applying`. Fix Git, verify the position, then use `vault_ratify` with `resolve_interrupted: "landed"` to finish without replaying the write.
- Review and restage pending position proposals created by older servers. Those proposals lack the marker used for automatic conflict logging. Run the position integrity check in `vault_lint` to review historical gaps. Existing decisions and logs are never backfilled.
- Older save-time input hashes cannot establish what an author read. To establish a fresh baseline, use a unique `run_id` for an intentional reread and its dependent write.

## [3.20.1] - 2026-11-26

### Security

- **Sync restore normalizes manifest paths before exclusion checks and matches exclusions case-insensitively** — `restoreVault` previously ran `isExcluded()` on raw manifest keys before resolving them, allowing non-canonical forms (`./.git/config`, `.git//config`, `a/../.git/hooks/pre-commit`, backslash separators) or mixed-case paths (`.GIT/config`, `.Git/Hooks/pre-commit`) on case-insensitive filesystems to bypass the `.git/config`, `.git/hooks/`, `.daftari/`, and `node_modules` exclusions. Restore now normalizes and confines every manifest path first, refuses non-canonical manifest paths, and evaluates exclusions case-insensitively.
- **Lifecycle write tools enforce collection RBAC on canonical paths and gate `vault_promote` on collection write access** — `vault_append`, `vault_deprecate`, `vault_set_confidence`, `vault_set_tier`, `vault_supersede`, `vault_unsupersede`, and `vault_merge` now pass the canonical `relPath` (rather than the raw caller string) to `collectionOf()` and enforce a pre-load physical `targetCollection` write check, closing aliased-path (`allowed/../restricted/doc.md`) collection bypasses and pre-load existence oracles. `vault_promote` now also checks collection `write` permission in addition to `promote`.

## [3.20.0] - 2026-11-19

### Security

- **Retiring a canonical document now needs the `promote` grant** — `vault_deprecate` and `vault_supersede` checked only collection `write`, while `vault_unsupersede` (restoring a retired document) needed `promote`. A writer could retire canonical knowledge it could not restore. Any write whose prior status is `canonical` and whose post-state is not now needs `promote`, mirroring the 3.18.0 rule for entering canonical. That covers `vault_deprecate` and `vault_supersede` of a canonical document, `vault_merge` when either source is canonical (merging it away supersedes it) or when the result gives a canonical target a non-canonical status, and a `vault_write` status change away from `canonical` (to `deprecated`, `superseded`, `archived` or `draft`). Under `vault_ratify` of a staged deprecate, supersede, merge or write, the ratifier's grant counts. The refusal names the grant and the alternatives: stage it with `vault_stage_action` for a ratifier with `promote`, or ask a role with `promote`. Retiring a non-canonical document still needs only `write`, editing a canonical document without changing its status is unchanged, and operator servers (no `--role`) are unchanged. `vault_set_tier` and `vault_set_confidence` do not change status and are not affected. **Upgrade note:** roles with `write` but no `promote` — for example the `analyst` role in docs/deployment.md, agent or curation-loop roles, and `ratify`-only reviewer roles — are now refused when they deprecate, supersede or merge away canonical documents, directly or by ratifying a staged action. Grant `promote` to roles that should retire canonical knowledge, or route those changes through `vault_stage_action` to a ratifier that holds it. Roles with `promote` (the `curator` and `admin` examples) are unaffected.

### Fixed

- **Interrupted staged-action approvals recover cleanly** — three gaps left by 3.18.0's exclusive decisions. `vault_ratify resolve_interrupted: "landed"` recorded the action ratified without committing a file written just before the crash (9 of 30 SIGKILLs left it on disk, uncommitted); it now commits every path the action writes that differs from `HEAD`, authored as the interrupted approver, and refuses "landed" — pointing at `"not-landed"` — when the target is missing or its body differs from a `write`/`merge` payload. A lease left in `.daftari/locks.db` by a crashed decider or writer blocked retries for up to 60s; holders now record a host tag, and a lease whose holder is on this host under a dead pid is purged at once (other hosts and older holders still expire by TTL). `daftari distill --propose` staged without the vault process lock; it now takes it (mode `cli`) before extraction, like `--review --yes`, and exits 6 without spending LLM calls when a serve or stdio session holds the vault.
- **A source edited or deleted outside Daftari no longer reads as `current`** — compiled-edge staleness read only Daftari's own write log, so a source changed in Obsidian, an editor or a `git pull` kept reporting `current: unchanged since baseline` on `vault_read`, `vault_search`, `vault_staleness` and `vault_receipt`. Each new `consumes` edge now records the source's content hash at compile time (`unit_hash`: sha256 of the file text, CRLF folded to LF). At query time each compiled source is re-hashed from disk, at most once per request. A different hash with no logged Daftari write gives the same `pending-broken` an in-Daftari edit gives, with a reason saying the change was made outside Daftari. A whitespace-only edit counts as a change; a CRLF-only re-checkout does not. A source missing from disk is `unverifiable` with a "deleted" reason, with or without a reindex. Edges minted before this release have no hash and keep the old behaviour for edits until their artifact is recompiled. Grounding at risk (#676) is unchanged: it reads `sources` frontmatter state, not compiled-edge staleness.
- **A deleted source is named as deleted to a reader who can read everything** — `vault_read`, `vault_search` and `vault_staleness` folded every unverifiable upstream into "upstream inputs outside your read scope have pending changes", even for a role with `read: ['*']`. Such a reader now gets the named row and a "deleted from the vault since this document was compiled" banner. A restricted reader still gets only the coarse bucket, so a deleted source stays indistinguishable from a hidden one (#416).
- **Run and trace journals are gitignored** — `runs.jsonl`, `birth-trace.jsonl`, `revision-trace.jsonl`, `tension-scan-state.json` and `morning-report.md` under `.daftari/` join the governance journals in the vault gitignore template (and its upgrade path). Like the others, they are carried by a Daftari backup, not Git. Already-tracked files stay tracked until `git rm --cached`.
- **The MCPB no longer ships local caches or workspace packages** — `.mcpbignore` now excludes `packages/`, `examples/` and any `.cache/` directory. Packing in a tree where the test suite had run shipped the ~86 MB model cache that `@huggingface/transformers` downloads, and a locally installed `packages/router/node_modules` would have shipped dev tooling.

## [3.19.1] - 2026-11-18

### Security

- **Dependency updates clear all critical and high Dependabot alerts** — `@modelcontextprotocol/server` 2.4.0, `@modelcontextprotocol/node` 2.1.2, `@modelcontextprotocol/client` 2.4.0, `@modelcontextprotocol/sdk` 1.32.2 (root and router), `zod` 4.6.7, `sharp` 0.35.5, `js-yaml` 3.15.2 (via gray-matter), `vitest` 4.1.12, and `next` 16.4.6 in the Berlin Bureau example. All within existing semver-minor ranges; Biome stays at 2.5.x (2.6 adds lint errors). Two moderate findings remain, `glob` and `minimatch`, which only have fixes in a new major.


## [3.19.0] - 2026-11-18

### Added

- **Review-burden instrumentation and `daftari review-stats`**. Before this, a vault could not show whether a human ever reviewed anything. On one real vault, every one of 2,979 staged decisions turned out to be agent self-clearing, and no human decision could be timed. Every review decision now appends a content-free line to a new git-ignored journal, `.daftari/review-log.jsonl`. That covers staged-action ratify, reject and expiry, board dispositions, tension resolutions, and direct `vault_promote` calls. Each line records `decided_by_kind` (`human` / `agent` / `unknown`) and `changed_anything`. Board listings (MCP and HTTP) and the court docket record the first time each item was shown to each kind of reviewer. Tension logging records an open event. `decided_by_kind` is derived only from the authenticated principal, never from a caller-supplied `principal`, `--by` or `agent`. The new optional `principal_kinds:` config maps principals to kinds. Without a mapping, the browser-login identity counts as human, `agent:`/`system:` principals count as agents, and everything else is `unknown`. Staged-action decision records and board disposition events also carry `decided_by_kind`; older records read as `unknown`. `daftari review-stats [--since 30d] [--json]` reports decisions by kind and surface, the share that changed the vault, p50/p90 time from first shown to decided per decider kind, and tensions opened, resolved and backlog per week. See docs/operator-workflows.md, "Measure review burden".

- **Grounding at risk: a document is flagged when a source it cites is contested, expired or retracted** (#676) — before, a decision resting on four expired assumptions looked clean everywhere, and a contested assumption reached it only through a `vault_receipt` call that did not say which source. A document's grounding is now at risk when a vault source it cites in `sources`, one hop up, is party to an unresolved tension, past its `ttl_days`, past its `valid_until`, superseded, or deprecated/archived. One shared function feeds every surface. `vault_read` gains a `grounding_at_risk` block with a banner, and search hits gain `groundingAtRisk` plus a `grounding at risk: <source> — <reason>` summary line. `vault_receipt` gains `cites-expired-upstream`, and each receipt source carries `groundingAtRisk`, which names the source behind its contested, expired, superseded and retracted flags. The board gets a `grounding-at-risk` card on the dependent. Sources the caller cannot read are left out entirely, so nothing about them is disclosed. Measured on a 1,477-document vault: about 8 µs per document, with no measurable change in search or read latency. **Behaviour change:** `daftari sleep` now wakes any live accumulation document whose grounding is at risk, including drafts, except a non-canonical document whose only risk is a contested source (read, search, receipt and board still show it); before, it woke only canonical documents and never for a contested or expired source. A draft citing a retracted source used to stay silent and now wakes. On a ~1,500-document vault the wake list grew from 1 to 2 today and from 6 to 10 two months out.

### Fixed

- **Governance journals have a declared home; restores keep secrets owner-only; `asof` stops reporting a confident zero** — `.daftari/tensions.md`, `board-dispositions.jsonl` and `distill-receipts.jsonl` were neither gitignored nor committed, so whether they reached a remote depended on an operator's `git add -A`. The receipt store and `docs/architecture.md` also said receipts were gitignored, which was not true. Policy: **Git carries your knowledge; a Daftari backup carries your governance.** All three are now in the vault `.gitignore` template. The upgrade of an older vault's Daftari block now appends every template rule it lacks, not a hand-kept subset; that subset had missed `auth-log.jsonl`. This upgrade runs on `daftari import` and on `daftari serve` with integrations. Appending a rule never untracks a file that is already committed: run `git rm --cached .daftari/<journal>` to stop tracking one. `daftari asof` read the tension log from git, where it never lands, and printed `open then: 0` over tensions that were open. When the log is not in git at the commit, it now prints `open then: **unknown**` with the reason, and the JSON report has `openThen`, `openedSince` and `resolvedSince` set to `null` plus a `thenUnavailable` string. **JSON shape change** for `--output-json` consumers. `daftari sync --restore` wrote every file with the umask default, so `0600` files such as `session-audience` came back `0644`. The manifest now records owner-only paths (`ownerOnly`), and restore recreates them `0600`. Daftari's own secret files are restored `0600` even from an older backing. A restore only ever tightens a mode. On a vault that has Daftari write history but no governance journals (a git clone), reindex now warns that tensions, proposals, edges and provenance were not carried and that new `stage-`/`tension-` IDs restart at `001`, reusing IDs in the history. Reserving IDs from history was rejected because those IDs are not reliably recorded in commits. New `docs/deployment.md` section: "What Git carries vs what a Daftari backup carries".
- **Restricted blast no longer reveals a hidden doc through a distance gap** — the RBAC filter on `vault_tension_blast`, the `dependents` advisory on `vault_deprecate` / `vault_supersede`, and the `vault_erase` plan dropped unreadable docs but kept each remaining doc's original distance. With E ← C1 (hidden) ← C2, a restricted reader saw C2 at distance 2 with nothing at distance 1. C2's readable `sources` names C1, so the gap told the reader that a doc they cannot read cites E. All three surfaces now go through one shared filter (`computeBlastForReader`), which computes distances, counts and `max_depth` over the readable subgraph only and never walks through a hidden doc. A readable doc reachable only through hidden docs is left out of the list and counted in the coarsened `hidden_downstream` bucket, with no distance. A readable doc that also has a readable path is shown at that path's distance. Roles that can read every doc see the same result as before. For a caller without a wildcard read grant, `vault_lint` now reports a broken `sources` / `superseded_by` ref as `unresolvable or unreadable reference(s)`, the same rule `vault_receipt` uses for `cites-unreadable-source`. Before, a hidden but live source was reported as plain "unresolvable", which claimed it was missing. **Behaviour change:** in those layouts restricted readers see fewer downstream entries and a lower `primary_blast`, and the remainder moves to `hidden_downstream`.

## [3.18.0] - 2026-11-18

### Added

- **Citation-integrity check on distilled claims** (#565) — at extraction time, every number, date and quoted span a claim cites is checked verbatim against the chunk it came from. Proposals for claims that cite something carry a `### Citation check` Provenance subsection with the count checked and any violations; uncited claims are unchanged. Advisory only: literal match, does not catch paraphrase, and nothing blocks on a violation.
- **`vault_patch` and `vault_unsupersede`** (#640) — `vault_patch` changes named frontmatter fields and exact-match body spans without resending the document, through the same write path as `vault_write` (validation, hooks, tier guards, provenance, auto-commit, propose-only staging). Changing `ttl_days` on a 15 KB document now sends under 1 KB. Lifecycle and protected fields are refused with a pointer to the owning tool. `vault_unsupersede` reverses a supersession: it returns the document to `draft`, clears `superseded_by`, and logs an `unsupersede` provenance entry with who, when, and why. It needs the promote grant; propose-only roles stage the new `unsupersede` action for `vault_ratify`.
- **`vault_chains`: the end of every supersede chain** (#642) — one call lists, per chain, the current entry, its status and date, and the entries it replaced, with no seed. Chains that end in a draft or a retired document, loop, dangle, or carry a superseded status with no pointer forward are flagged; `flagged_only` narrows to those. Under RBAC, unreadable documents are omitted and chains are never stitched across them. Full tier; does not cross federation mounts.
- **`amends` frontmatter: link a later entry to an earlier one it amends or fulfils, without replacing it** (#643) — for a claim that stays true as written, so `vault_supersede` would be wrong. Declared on the later document through `vault_write`, so the earlier file is never written and its review clock does not reset. Search hits and `vault_read` on the earlier document show `amendedBy` (path, title, status, preview), and the search summary line reads `amended by: <path>`. Unreadable amenders are omitted, with no marker or count. Unresolvable targets return `amends_warnings` and appear under the new `danglingAmends` lint check. `amends` is now a reserved built-in: a vault declaring a schema extension of that name must rename it. The index schema bumps to 14, so the first start after upgrade rebuilds the index.
- **`vault_question_candidates`** (#647) — an open question closes only when its exact text lands in some document's `questions_answered`, so reworded answers left it open. The new full-tier tool lists, for each open question, the documents touched since it was raised whose title or `questions_answered` read closest in meaning, for a curator to accept or reject. Read-only and paged; embeds through the active provider, falling back to term overlap (`vectorUsed: false`). Nothing is closed automatically.
- **`series` frontmatter field: dated snapshots stop going stale forever** (#645) — mark a run of write-once documents (weekly reviews, say) with a shared `series: <name>`. Staleness is judged on the newest member by `created`, so the TTL fires when no new snapshot has been written, not on each old one. Applies to `vault_lint`, `vault_status`, the board, `daftari sleep` and `daftari interview`; the per-document decay banner on `vault_read` and search does not read it yet. A vault that declared `series` as a schema extension must remove or rename it.

### Fixed

- **`canonical` now needs the promote grant on every write path** (GHSA-9xvg-2282-4xgp) — the docs said `canonical` is reached only through `vault_promote`, but a role with `write` and no `promote` could reach it three other ways: `vault_write` creating a canonical document or updating a draft to canonical, a `vault_merge` frontmatter override, and `vault_ratify` of a staged write by a ratifier without `promote`. All of these are now refused for a role without `promote`, with `access denied: role '<r>' cannot promote documents` and a pointer to `vault_promote`. The check reads the status that would land: an omitted `status` inherited on update, one set by a transform hook, and a merge result that inherits `canonical` from `path_a` all count. A merge into a target that is already canonical needs only `write`, matching `vault_write` edits of canonical documents. Under `vault_ratify` it is the ratifier's grant that counts, for staged writes and merges alike. A role with `promote` may still write a document as `canonical` directly. Unchanged: editing an already-canonical document without changing its status needs only `write`, and operator servers (no `--role`) are not checked. **Upgrade note:** agent roles without `promote` that wrote documents as `canonical` will now be refused. Write them as `draft` and promote, or grant the role `promote`.
- **Staged-action decisions are exclusive and survive interruption** (GHSA-9xvg-2282-4xgp) — two decisions on one staged action used to race. An approve and a reject sent together both succeeded and left a `[rejected, ratified]` log over a landed write (120/120 trials); two approves 72–76 ms apart applied a `write` twice in about half of trials; an approve killed after its write but before its decision stayed pending and was applied again on retry; and `daftari distill --review --yes` ratified from a second process while a serve held the vault. Now each decision runs as the only decider of its action (in-process queue plus a `locks.db` lease that holds across processes), so the loser of a race gets an error and nothing is applied twice. The log refuses a second disposition. An approve records `applying` before it dispatches; a failed or shadow dispatch returns the action to `pending` as before, and one left `applying` by a crash is refused by approve, reject and the expiry sweep. `vault_lint` lists it first with `interrupted: true`. Settle it with the new `vault_ratify` argument `resolve_interrupted`: `"landed"` records it ratified, `"not-landed"` reopens it; neither applies anything. `distill --review --yes` now takes the vault process lock in a new `cli` mode. While a live serve or stdio session holds the vault it ratifies nothing and exits 6. A stdio start refuses while that batch holds the vault instead of SIGTERMing it. Older logs need no migration.
- **`vault_receipt` checks the cited documents' own sources** (#675) — empty flags were documented as "current, grounded, uncontested", but the receipt looked only at the cited document. A claim whose evidence had been deprecated, superseded or contested, or whose `distill:` source was deleted, still came back with no flags. Each cited document's `sources` are now checked one hop up: `cites-unverifiable-source` (distill, web, other URI schemes, legacy strings that name no document, `repo:` refs the caller cannot verify), `cites-broken-source` (a deleted vault document or missing `repo:` file), `cites-superseded-upstream`, `cites-retracted-upstream` (deprecated or archived), `cites-contested-upstream` (an open tension the caller can see), and `cites-pending-broken-upstream` (the compiled-edge staleness `vault_read` reports). A source the caller cannot read raises only `cites-unreadable-source`; for a caller who cannot read every collection, a deleted source reads the same way, so no hidden document's existence, title or state is disclosed. Each receipt source carries its own `upstreamFlags`, and the tool description now says exactly what empty flags cover. `repo:` sources are still checked for existence only.
- **Root files and clippings no longer read as invalid documents** (#646) — new `ignore` config key: paths or globs of files that are not vault documents. Ignored files leave status, lint, search and the other walkers, and write tools refuse them; they stay on disk, in git, and readable by exact path. A file at the vault root is also no longer a collection of its own: without a frontmatter `collection` it derives none, so `vault_status` stops listing it and only wildcard roles can read it. A role that listed a root filename in `read` or `write` loses that grant. The index rebuilds once on upgrade. `okf import` and `import langgraph-store` skip ignored targets and report them; `interview ask` refuses an ignored target before the first question. All three now fail on a malformed `config.yaml` instead of writing anyway.
- **`daftari distill` retries chunks that failed in an otherwise successful run** (kphd) — when some chunks errored and others produced claims, the source's hash was recorded and the next run no-op'd, so the failed chunks were never extracted. Their anchors are now kept in `.daftari/distill-state.json` (`failed_chunk_anchors`, per scope for `--sender` passes); the next run over the unchanged source re-extracts only those chunks and says so on stderr (`re-extracting N previously failed chunk(s)`, `N chunk(s) pending retry on the next run`). Exit code on a partial run is unchanged (0).
- **The orphan check counts `sources` citations** (#641) — a `sources` entry that resolves to a vault document is now an inbound edge, so a document cited only that way is no longer an orphan in `vault_lint`, on `vault_read`, or as `orphan: true` on search hits. `retiredStillLinked` stays body links only, because `lifecycleConflicts` already reports canonical documents citing retired ones. A backticked vault path is not an edge; an orphan's lint finding names the documents that mention it that way, and `vault_lint` gains `orphanSummary` (`noInboundLink`, `nothingRefers`). Index schema 15; existing indexes rebuild on next open.
- **`superseded_by` loops are refused and linted** (#639) — `vault_supersede`, `vault_deprecate`, and `vault_merge` refuse a write that would close a loop among documents the caller can read, and write nothing; `vault_supersede` returns a `successor_warning` when the successor is itself superseded or deprecated. New advisory `supersedeChains` lint check: one finding per loop, one per chain ending on a non-canonical document.
- **Release metadata drift; MCP registry publishing** (slrf) — `server.json` (1.32.0) and `manifest.json` (3.13.1, no tools) had drifted from npm. New `npm run sync:release` syncs both to `package.json` and lists every registered tool in the MCPB manifest; `test/release-metadata.test.ts` fails CI on drift. A tag push now also publishes `server.json` to the official MCP registry via GitHub OIDC (pinned, checksummed `mcp-publisher`).
- **Tension log fields can no longer forge lines or blocks** — every free-text value written to `.daftari/tensions.md` (title, claims, logged-by, principal, positions, readers, resolution rationale/references) is flattened to one line at the single render boundary. Before, a line break in any of them could inject a `- **Label:**` line (e.g. a fake `Status: resolved`) or a whole `## ` block on re-parse.

### Changed

- **`vault_lint` returns a summary by default** (#644) — a full report ran to 88K+ characters on a 295-document vault, past what MCP clients accept. The default result is now `counts` per check plus clipped previews of the first few findings, with the staged and shadow lists previewed too; a 300-document vault delivers under 10,000 characters. `limit` and `offset` page each check, `nextOffset` gives its resume point, and `filter` keeps narrowing to one check, now 50 findings per call by default. Scripts that read the whole of `checks` should pass an explicit `limit`. Pages are cut after the visibility filter, so RBAC scoping is unchanged, and vault-global aggregates still read the same for every role.
- **`default_role` config key; `--init` vaults default to `admin`** (kg64) — a stdio server started without `--role` now runs as the config's `default_role` instead of silently becoming the deny-all guest. `daftari --init` scaffolds `default_role: admin`, so a fresh local vault works out of the box. Existing vaults without the key keep the deny-all guest default; `daftari serve` ignores it. An undeclared role name is a malformed-config error.

### Security

- **Board session cookies are bound to their deployment** (3p4.8) — the signed session payload now carries a per-vault random audience (`.daftari/session-audience`, gitignored, generated on first `serve`), and `/board` accepts a cookie only if it matches this vault and the configured `server.auth.session.maps_to` user and role. A validly-signed cookie from another deployment sharing the key is rejected. Existing board sessions are invalidated once; log in again. Docs now require a unique signing key per deployment.

## [3.17.0] - 2026-10-25

### Added

- **Daftari as a plugin for Claude Code, Cowork, ChatGPT, and Codex** — `plugins/daftari/` carries both an [Agent Plugins](https://agent-plugins.org) manifest (ChatGPT / Codex, via `.agents/plugins/marketplace.json`) and a Claude plugin manifest (Claude Code / Cowork, via `.claude-plugin/marketplace.json`), sharing one `daftari-memory` skill that tells the agent when to search, write drafts with truthful provenance, supersede, and leave contradictions visible. Claude installs prompt for a **vault folder**. See `docs/agent-plugin.md`.
- **`--init-if-missing`** — the stdio server seeds an empty vault (no example documents; summary to stderr so stdout stays JSON-RPC) when `--vault` is missing or an empty folder (Finder's `.DS_Store` ignored), serves an existing vault as-is, and refuses a non-empty folder that is not a vault rather than serving arbitrary files as one.

## [3.16.0] - 2026-10-03

### Added

- **Cross-vault private→shared leak gate** (opt-in, default off) — a `visibility: private|shared` vault flag and a `leak_gate.mode: refuse|warn|off` block. In `refuse`, a write to a `shared` vault is blocked when the same agent run (`run_id`) read a `private`-visibility source, correlated via a cross-process, run_id-keyed session ledger (no document paths stored). A `visibility: private` vault defaults to an active mode so its reads are journaled — `refuse` on the shared vault alone is enough. Covers `vault_write`/`append`/frontmatter tools and `vault_merge` — every one accepts an optional `run_id`, so agents can use them on a `refuse`-mode shared vault; fail-closed (run_id-less agent write, unreadable ledger, or un-journalable private read all deny). Documented limitations in `docs/leak-gate.md` (rephrase laundering + single-host ledger are out of scope).

## [3.15.0] - 2026-09-29

### Added

- **Local `ollama` LLM transport** — `--transport ollama` (or `DAFTARI_LLM_TRANSPORT=ollama`) runs distill/sleep/consolidate/eval against an OpenAI-compatible server on this machine (default `http://127.0.0.1:11434/v1`, override `DAFTARI_OLLAMA_BASE_URL`). Loopback-only by construction: an off-host base URL is refused, never honored — the transport's guarantee is that source text never leaves the box. No API key needed. Distill receipts record `provider: "ollama"`.

### Fixed

- **Distill dropped every assistant-side claim** — a `--sender user` pass then a `--sender assistant` pass over the same session file shared one whole-file content hash, so the second pass matched the first and returned `noop` after already paying for extraction. Sender-scoped passes now keep their own hash (`scope_hashes`) on the same source entry; the landed-claim map stays shared. Unscoped callers are unchanged.
- **A new transport could silently bill the Anthropic key** — four copies of an `openrouter ? … : anthropic` ternary (distill, sleep, consolidate, eval) are replaced by one `createTransportClient`, so an unhandled transport can no longer fall through to Anthropic.

### Changed

- **OpenRouter requests ask for zero data retention** — every OpenRouter call sends `provider: { zdr: true }`, routing only to ZDR endpoints (Haiku 4.5 → Amazon Bedrock / Google). A model with no ZDR endpoint now errors ("No endpoints found matching your data policy") instead of falling back to a retaining provider.

## [3.14.0] - 2026-09-16

### Added

- **Microsoft 365 (Graph) human-selected document ingestion connector** (#492, #514) — a third `ProviderAdapter` alongside Google Docs and Notion: Entra OAuth with rotated refresh tokens, Graph `delta` discovery over an opaque-cursor contract, bounded fetch/download with no token leak on the SAS redirect, webhook subscriptions (timing-safe verify, one per drive), enrollment resolve/estimate/status routes, and a File Picker page (vendored MSAL, exact CSP, no token ever reaches Daftari). Native OOXML (docx/pptx, speaker notes preserved) and `pdfjs-dist` text-layer PDF extraction run through a new provider-neutral `src/extract/`, with a bounded `worker_threads` harness and zip-bomb/entity-expansion/encrypted-file guards. Declassification is explicit and twice-gated rather than inherited from per-source permissions. Known follow-ups (bead-tracked, none blocking): per-enrollment status counts need `enrollmentId` engine plumbing, and the picker doesn't yet render the pre-consent cost/readers estimate.
- **Viewer R11: code syntax highlighting** (#572) — the `/board` viewer highlights code blocks, continuing the R-series redesign.

### Fixed

- **Search walker/watcher parity** (#537, #560) — the file walker and the live watcher applied different rules for which documents count as managed, so a change could be indexed on one path and missed on the other. They now share one exclusion implementation.
- **Sleep tension-scan retries failed verdicts** (#539) — a failed or unparseable LLM verdict during the tension scan logged no conflict and was then treated as judged, so it was never revisited. Only successfully-judged pairs are now skipped on the next scan; failures are retried.

### Changed

- **Dependency bumps** (#563, #564, #567, #568, #569, #570) — `tsx`, the npm-minor-and-patch group, `hono` (root and `packages/router`), and `sharp`/`next` in the Berlin Bureau example app.

## [3.13.1] - 2026-09-06

### Security

- **OKF import confinement and validation** (#540) — preflight the complete import batch before mutation, reject unsafe source and destination paths and conflicting destinations, and validate imported frontmatter before writing. Includes regression coverage for path confinement and failure recovery.
- **Dependency fixes** (#557) — override sharp and adm-zip to patched versions.

### Fixed

- **OKF failure reporting and retries** (#540) — report incomplete writes, commits, and indexing as failures. Retrying unchanged documents completes pending commit or indexing work without an empty commit. Runtime write failures can still leave partial files; the CLI reports that state explicitly.
- **Webhook registration** (#558, #559) — persist two-phase webhook registration state before provider callbacks, support plaintext validation echoes, and avoid replacing pending webhook state while an existing webhook remains fresh.

## [3.13.0] - 2026-09-05

### Added

- **Declared frontmatter filtering in search** (#513) — a bounded `indexed_fields` config promotes scalar `schema_extensions` into a typed, rebuildable `document_fields` projection, and `vault_search` gains AND-composed equality and range predicates over those fields (deterministic queryless filtering and exact filtered-vector ranking). Filter values compile to bound SQL parameters, RBAC and validity constraints apply before filter limits, hidden documents stay omitted, and existing unfiltered KNN behavior is unchanged. The projection rebuilds when its config fingerprint changes while preserving durable embeddings.

### Fixed

- **Connector updates stay retryable** (#553, #534) — a failed connector update no longer persists a new revision under the old completed hash; changed revisions keep their empty-hash pending marker until distillation succeeds, so a later sync retries the failed work instead of skipping it. (Revisions already persisted as falsely-complete are not auto-migrated and need a targeted refresh.)
- **Exact Git path history preserved** (#553, #538) — bulk Git history parsing uses NUL-delimited fields and preserves exact pathnames instead of trimming trailing whitespace on quoted, newline-delimited paths, covering accented/CJK names, tabs, embedded newlines, and control-byte prefixes.

### Changed

- **Dependency and CI bumps** (#497, #483, #502, #503, #504, #434) — the npm-minor-and-patch group plus `qs`, `fast-uri`, `vitest`, and `actions/upload-artifact` are updated.

## [3.12.1] - 2026-08-27

### Security

Hardening pass from an internal security audit (advisories GHSA-8896-gmfh-87m5 and a companion advisory covering the serve findings).

- **RBAC read gated on the canonical path** — `vault_read` and the `daftari://` resource read now derive the access-control collection from the resolved canonical path, not the caller-supplied path, closing a read-authorization bypass via noncanonical paths.
- **Backups no longer carry executable hook modules** — vault hook modules are excluded from the sync/backup channel in both directions and the hook loader is realpath-confined, so a poisoned restore cannot deliver code a later write would execute.
- **Bounded `/mcp` request body** — the request body is capped (`server.limits.max_body_bytes`, default 4 MiB) and read under an absolute deadline before processing, bounding memory/slot exhaustion from oversized or slow bodies.
- **Trusted-proxy CIDRs** — `X-Forwarded-For` is honored only from configured `server.trusted_proxies` CIDRs, with the client taken from the first non-proxy hop, so a direct client cannot forge their rate-limit/penalty key. **Breaking:** the boolean `server.trust_proxy` is removed — set `server.trusted_proxies` (a CIDR list) instead.
- **Filesystem storage backend realpath-confined** — the fs backend rejects symlinked path components that escape the vault root.
- **CI security-review action pinned** — the third-party GitHub Action that holds repository secrets is pinned to a commit SHA.
- **Penalty box hard cap** — the per-source auth-failure penalty box stays bounded under source-IP churn.

## [3.12.0] - 2026-08-26

### Added

- **Continuous Google Docs and Notion distillation** (#490) — a provider-neutral integration engine ingests external documents (Google Docs, Notion) into the distill pipeline on a refresh/webhook contract, with encrypted integration state, validated adapter capabilities, verified webhook result contracts, deduplicated unavailable-source events, and preserved review retries.
- **Containerized `daftari serve`** (#488) — a multi-stage Dockerfile (native modules built in-image, git for the auto-commit layer, default embedding model baked in for offline cold starts, non-root under `tini`) plus a `.dockerignore` and Azure Container Apps deployment guidance in `docs/deployment.md` (single pinned replica, Azure Files mount with `nobrl` for SQLite over SMB, secrets as env vars). Also fixes a container-specific process-lock footgun: a crash-orphaned lock naming the replacement process's own pid is now treated as stale rather than mistaken for a live holder.
- **Graph-augmented retrieval** (#453) — `vault_search` can expand results across the belief graph, surfacing documents connected to a hit rather than only lexical/vector matches. Opt-in and default-off, so existing retrieval behavior is unchanged unless enabled.

### Changed

- **Outcome-driven README** (#482) — the README is reworked into an outcome-driven front door that leads with what Daftari does for a reader before the mechanics.
- **Dependency bump** (#484) — the npm-minor-and-patch group is bumped with 5 updates.

### Fixed

- **Robust model-JSON parsing** (#486) — `completeJson` in the OpenRouter eval path now parses model JSON robustly instead of failing on well-formed-but-unexpected shapes.
- **Load-sensitive test suite stabilized under concurrency** (#485, mpn.1) — teardown races and tight timeouts in the concurrency-sensitive suite are fixed, eliminating CI false-reds under load.

## [3.11.0] - 2026-08-23

### Added

- **Frontmatter schema inference and drift diff** (#478) — read-only `daftari schema infer` and `daftari schema diff` commands expose the vault's de facto frontmatter schema. `infer` reports every raw YAML key with occurrence/prevalence, observed types, capped distinct counts, bounded examples, and conservative enum-likeness; `diff` compares observations against built-ins plus `schema_extensions` and reports widely used undeclared fields, null-aware unused extensions, validator drift, and near-miss names. The undeclared-field gate defaults to 2 occurrences (`--min-occurrences` makes the threshold explicit); scope is required and canonical-path confined, symlink escapes and duplicate aliases are skipped as evidence, and hostile YAML/Markdown is converted to bounded safe output. README and adoption docs now put schema inspection before backfill. Fixes #299.
- **Typed repository-external source references** (#474) — `sources` gains explicit address-space semantics: `vault:` is strict root-relative and tier-0 enforced; `repo:` resolves against the configured `repo_root` with lexical and realpath containment and metadata-only verification; web/mail/distill/opaque references remain provenance rather than dependency edges. Missing, unconfigured, invalid, or escaping repo references surface under advisory `unverifiableSourceRefs`, and only real vault dependencies affect reverse graphs, write warnings, eval traversal, sleep wakeups, and ratification. Repo metadata verification is gated behind the opt-in `verify_repo_sources` role capability. Fixes #454.
- **Real sample-vault retrieval gate in CI** (#479) — every PR now runs 25 frozen, human-reviewable questions over the real sample vault through the shipped `vault_search` surface, under both pure lexical retrieval and the shipped default MiniLM fusion path. The fusion path is hermetic (35 committed MiniLM vectors replayed, no model load or network), with per-query ranks plus recall@5/recall@10/MRR/nDCG@10 goldens at tolerance 0; the gate fails on missing vectors, fallback, behaviorally inert fusion, lost provenance, or any changed rank/metric. Completes the CI remainder of #301.

### Changed

- **Sleep-extensions evidence ledger** (#97) — closes the stale umbrella without
  conflating two different loops: the production N=0/1/2/3 experiment kills the
  proposed difficulty-adaptive repeated tension scan, while the separately
  shipped `daftari consolidate` scheduler/panel loop keeps its own calibration
  gates. The current architecture and CLI help now state the real safety
  posture: LLM modes require an explicit `shadow_mode`; `true` journals without
  applying edge writes, while `false` permits admitted consolidation writes.

### Fixed

- **Board login autofill** (#463) — the `/board` sign-in form was a lone password input, so browser password managers skipped it (no save/autofill offer, forcing a retype each sign-in). It now pairs the password with a `username` field prefilled from the configured session user (`maps_to.user`), `autocomplete="username"`, `readonly` — the server ignores it, it exists only as an autofill anchor. Fully addresses Chrome; Safari still requires an `https` origin (a bare-IP `http://` origin is non-saveable by design).
- **Stale `vault_merge` snapshots rejected** (#470) — `vault_merge` composed its three-file write set before acquiring locks, so a concurrent update/create in that gap could be silently overwritten. Each canonical source/target input is now snapshotted and revalidated while holding the complete sorted lock set; any drift rejects the whole operation as `stale merge` before the first write. Closes #469.
- **Dangling qualified refs no longer retarget by basename** (#471) — a qualified reference that no longer resolves stays dangling instead of inheriting a surviving document that shares its basename; basename fallback is restricted to genuinely bare references and duplicate basenames are treated as ambiguous. Applies through the shared resolver used by lint, blast/backlinks, sleep wake, view rendering, and write advisories. Closes #417.
- **Historical erasure gated on an acknowledged dependents plan** (#472) — when a live erase target has downstream dependents, the operator must acknowledge the exact current pre-scrub plan (`vaultErasePlan` returns targets, dependents, a coarsened hidden remainder, HEAD, and a deterministic `plan_hash`) before the irreversible rewrite; the plan is recomputed at the last reversible point and any target/graph/permission/HEAD drift aborts. Zero-blast compatibility is preserved; neither `vault_erase` nor its planner is MCP/CLI-registered.
- **Vanished consolidate endpoints stop retrying** (#473) — a due edge with a vanished endpoint is now a terminal `missing_endpoint` advisory for that consolidate cycle rather than executable revision work; skipped pairs consume no queue budget and cannot create a false unserved-backstop exit. The edge store is untouched (no auto-revoke, contest, panel, or LLM call); valid pairs including directed cycles retain the existing revision path.
- **Distill sources labeled born-unverifiable** (#475) — `distill:<source-id>#<claim-key>` surfaces as structured born-unverifiable provenance on local and federated `vault_read` with its re-derivation contract, and `vault_lint` and board findings carry the same advisory label even without repo metadata verification. `PRIVACY.md` now states that raw distill input transits Anthropic or OpenRouter and distinguishes Daftari retention from provider retention. Fixes #422.
- **Compiled-edge coverage gaps surfaced** (#476) — `vault_staleness` report mode carries a separate `compiled_edge_coverage` summary (no-data/partial/complete), so removing the gitignored consumes log flips an instrumented vault to no-data rather than resembling an all-current graph; `vault_lint` exposes the same monitor. Access-controlled counts stay scoped to caller-readable documents and the monitor names no paths. Fixes #420.
- **Vanished-source wake coverage** (#477) — the circadian sweep now wakes fresh canonical accumulation dependents when an explicit vault source or current compiled unit disappears, and recovery evidence distinguishes a path last seen in Git (with the exact containing commit, recoverable via asof) from one absent from history or unavailable history. The Morning Report renders each wake trigger instead of framing every task as TTL decay; legacy/external references stay opaque and the pass remains advisory. Fixes #421.
- **Distill proposal staging** (#466) — `assembleBody` no longer prepends a frontmatter fence into the proposal body (which `vault_write` re-added at ratify time, doubling frontmatter on every landed distill draft), and `titleOf` truncates at a word boundary with no ellipsis instead of mid-word at 80 characters.
- **Test-suite lint cleanup** (#465, #430) — replaced 279 non-null assertions across 16 test files with a runtime-checked `requireDefined` guard and cleared the attestation-template lint infos; no production behavior change.

## [3.10.0] - 2026-08-19

### Changed

- **Instrument-panel view redesign** (#460) — the `daftari view` / `daftari serve` web surface moves to a single dark instrument-panel system, decided on a design canvas after exploring a refined kanban, a triage queue, and a ledger table against the shipped board: flat, square, hairline rules, mono-dominant chrome, with the epistemic colors as the only color on screen (green = strong, amber = caution, orange = weak/hazard, rose accent = contested — the keystone signal keeps its own channel). The vault board's five kanban columns become a disposition stat strip over one dense findings table grouped by source: disposition is a cell, not a place. Rows carry the certainty word plus tone mark, back-links, evidence, waiting rationale/expiry, an N/A/W/R/D state indicator, and the accept/defer/dismiss/resolve controls unchanged (`data-id`/`data-board-action`/CSRF wiring byte-identical). The table iterates the canonical `FINDING_SOURCES`, so a future source adapter cannot be counted but silently unrendered; the age column derives from an injected clock, keeping the renderer pure; narrow viewports stack rows into cards. `/doc`, `/graph`, the index, dashboard, and `/board/login` all adopt the palette; the graph client and legend resolve colors from the CSS tokens so the palette lives in one place.

### Fixed

- **`manifest.json` version drift** (#461) — the `.mcpb` manifest was still at 3.7.0, having drifted through the 3.8.0 and 3.9.0 releases; it now tracks the package version again.

## [3.9.0] - 2026-08-19

### Added

- **Board browser-login shim** (#458) — a signed, HttpOnly session cookie so an operator can reach the `/board` surface from a browser, which cannot send `Authorization: Bearer` on navigation. A new `server.auth.session` block names the env vars carrying the HMAC signing key and the login password, plus the identity a successful login receives (`maps_to`) and a configurable lifetime; the login form (`GET/POST /board/login`) mints the cookie (`HttpOnly; SameSite=Strict`, `Secure` when `transport_security: external`) and `/board/logout` clears it. The cookie is a third credential type composable with — and consulted only after — the existing bearer/OAuth paths: an invalid cookie is never a guest downgrade, a browser hitting `GET /board` unauthenticated is redirected to the login page while API clients still receive a `401`, and the signing key must be at least 32 bytes or the server refuses to start. State-changing board requests authenticated by cookie require a double-submit CSRF token (bearer-authenticated callers are exempt), and the board page now renders working accept/defer/dismiss/resolve controls plus a sign-out action.

## [3.8.0] - 2026-08-19

### Added

- **Vault Board** (#455) — a finding-centric curation surface that turns the detection surfaces (lint, staleness, edge-staleness, staged actions, tier-2 queue, tensions) into durable, dispositionable cards with stable identity across runs and an append-only disposition ledger (`.daftari/board-dispositions.jsonl`, operator-local, gitignored). Bounded agent authority is enforced by construction: a new `dispose` role capability gates human disposition (`vault_board_dispose` — accept/defer/dismiss/reassign), `vault_board_resolve` records a **system-authored** resolution only when the originating deterministic check no longer reproduces, and reopen-on-reappearance is emitted solely by reconciliation — no autonomous dismissal or prioritization. Findings and dispositions carry the vault's RBAC and no-existence-disclosure guarantees (both endpoints of an upstream edge must be readable; byte-identical errors for hidden vs absent, at both the tool and HTTP layers). Ships three MCP tools (`vault_board_list` / `vault_board_dispose` / `vault_board_resolve`) plus a `/board` + `/api/board` surface mounted in the `serve` path behind the existing bearer/JWT `authenticate()` and ops floor; the board page is server-rendered and XSS-escaped, with New / Accepted / Waiting / Resolved / Dismissed columns and per-collection/check/certainty/owner/age/document filters. Reconciliation is read-time — the board writes nothing when unused.
- **Version discovery** — `daftari --version` (and `-v`) prints the running version and exits. The version is also surfaced in-band: `vault_status` now returns a `serverVersion` field, so an agent already connected over MCP — which never sees the `initialize`-handshake `serverInfo` — can read the running version through a callable tool.
- **Distill receipts** (#423) — `buildReceipt` now carries the run's staging `runId` (the id stamped into artifact bodies) instead of a throwaway UUID, and each receipt is persisted to `.daftari/distill-receipts.jsonl` (operator-local, gitignored, never MCP-exposed) — so a run's provider/ZDR/cost facts join to the claims it produced.

### Fixed

- **Consolidate voting dedup** (#423) — the edge replay-guard dedup key now includes the observing model, so two different models re-deriving the same edge in one sitting count as independent votes instead of colliding as a replay.

## [3.7.0] - 2026-08-16

The multi-user hardening release (#399, #402–#411): single-user correctness is table stakes — this release is about what breaks when there are many users, and stopping it.

### Added

- **`daftari attest`** (#409; closes #298) — signed vault attestation bundles: an operator-only CLI producing an Ed25519-signed manifest (per-doc content hashes, contested/ratified status, open-tension counts, per-path git history, anchored to the full HEAD sha) derived entirely from markdown + git, verifiable offline with `daftari attest verify` — whose exit codes distinguish *forged* (1) from *stale* (4) — plus `daftari attest keygen`. The key rides `DAFTARI_ATTEST_KEY`, never config. When the key is configured, `vault_receipt` results carry an operator signature over the exact payload bytes `receiptHash` already covers. Threat model stated in the module headers: the signer is the operator; per-principal commit signing is deferred with recorded kill conditions.
- **The witness prices positions** (#402) — each principal's track record gains a position wager book in the doc book's currency, settled by the current ratification: live positions stake by confidence, dissent burns (resolved through the self-supersession chain, so re-minting the same stance never launders a burn while a genuine flip stays free), `accepted` standing dissent is priced 0 absolutely, alignment at ratify time earns flat credit with no bandwagoning, and pos-000 prices nothing. Positional tensions leave the doc book, and the flat-curve warning becomes composite over live positions.
- **Positional-tension lifecycle at N principals** (#402) — `vault_consolidate` accepts `resolve_tensions: "dissent"`: one ratification batch-resolves every open positional tension it adjudicated (chain-following superseded dissent; moot pairs stay open), recorded with the new **system-only resolution kind `consolidated`** — callers and the court stay fenced to the original four kinds. Plus a bounded jittered retry on `__tensions__` lease contention for system-generated mints, and `positionIntegrity` reconciliation lint for silently-failed mints and moot open tensions.
- **Serve multi-tenant ops floor** (#402) — a pre-auth per-IP penalty box charged only by auth failures, per-principal token buckets on the verified identity (429 + Retry-After), a global in-flight ceiling that rejects rather than queues (503), and an operator-only auth audit log (`.daftari/auth-log.jsonl`) with per-process-salted token hints. Config under `server.limits` / `server.audit`; defaults always apply in serve mode; stdio unaffected.

### Fixed

- **The assert/consolidate lost-update window** (#399, #402) — `vault_assert` and `vault_consolidate` wrote with no optimistic-concurrency token, so a writer whose lease window did not overlap the winner's silently erased another principal's position. `TargetDocument` now carries its load-time content hash, the position tools declare it, and a stale rejection reloads and recomputes once. Extended to `vault_promote`/`vault_deprecate`/`vault_set_confidence`/`vault_set_tier`/`vault_append` (#407), with a deterministic race-injection test seam and a mutation-verified end-to-end pin (#410).
- **Unserialized auto-commit** (#399, #405) — concurrent serve requests writing different files interleaved their `git add`/`git commit` sequences: one commit swallowed the other's staged file under the wrong author while the loser failed "nothing to commit". Commits are now serialized in-process, pathspec-scoped with literal pathspecs, bounded by a timeout (`GIT_TERMINAL_PROMPT=0` — a headless server never prompts), and a commit failure records provenance and reports accurately. Git author is the **authenticated principal** when an access context exists, with the claimed agent kept as a `Daftari-Agent` trailer (#399).
- **Stale ratify replays** (#406) — staged write proposals are anchored to the doc version they were computed from; ratifying after the doc moved fails loudly naming the proposal instead of clobbering interim positions.
- **Shadow mode leaked real tension mutations** (#404) — with `shadow_mode: true`, `vault_assert`/`vault_consolidate` no longer really mint or resolve tensions for doc writes that were shadowed no-ops.
- Federation mount-index test realpath flake on macOS (#403); suite-wide self-diagnosing vault teardown (retry loop + survivor listing) retiring a class of CI teardown races.
- **Edge staleness: new `unverifiable` class** (#416) — a dependent whose `compiled`/`declared`/`earned` upstream the caller can no longer verify (deleted, or evicted from a readable collection) previously reported a false `current`; it now reports `unverifiable` on `vault_read`, `vault_search`, and `vault_staleness`. RBAC-hidden upstreams are indistinguishable from deleted ones (no existence oracle); the reason string is always "source not in your readable vault". No persisted state — deletion is computed, never remembered.

## [3.6.0] - 2026-08-15

### Added

- **Read-only cross-vault federation** (#297; design spec #397, implemented in #398 and #400) — one daftari process can now mount other vaults read-only and compose reads and search over them, while everything that writes stays bound to the single canonical vault. Federation is read composition over sovereign vaults: **a mount exposes documents, not vault state** — tensions, edges, provenance, positions, lint, and themes never cross the boundary.
  - **Mounting** — a `federation.mounts` list in the canonical vault's config (alias + path, `index: full|lexical`, `optional`), config-only by design. Startup fails loud on a missing required mount, a non-vault directory, nesting with the canonical root, a duplicate real path, or a canonical file shadowing a declared alias prefix. A mount takes no process lock, and nothing is ever created under a referenced root — its derived index (WAL sidecars included) lives under the canonical `.daftari/federation/<alias>/` via an index-location redirect.
  - **Access** — the *referenced* vault's own config grants access via a `federation.principals` block keyed by authenticated principal, resolved to one of that vault's roles; an unmapped principal is the deny-all guest (with an operator stderr notice, never tool output). Only the granted role's `read` list is consulted; results are readable-subset only, per that vault's policy.
  - **Addressing** — federated documents use `<alias>:<path>` form with an explicit `vault` label on every result. Dispatch matches declared aliases only, so ordinary `:`-containing POSIX filenames stay canonical; collision safety is enforced by a mount-time scan plus write-tool refusal, never assumed from filename rules.
  - **Six tools federate** — `vault_search` and `vault_search_related` run per-vault pipelines under each vault's own policy (mounts are embedded with the canonical process's provider; `index: lexical` skips embeddings) and fuse with RRF across the per-vault rank lists, with an optional `vaults` scope parameter; `vault_read` serves mount documents validated against the referenced vault's schema extensions; `vault_index` and `vault_reindex` take a `mount: <alias>` parameter; `vault_status` gains a per-mount federation block. Every other tool refuses a federated target with one of two uniform errors, enforced by a registry guard test so a future tool cannot ship unclassified.
  - **Freshness** — startup-only per mount (no watchers on mounts); `vault_reindex {mount}` is the manual lever, and `vault_read` always re-reads from disk so document reads are never stale.
  - stdio-only in v1: `daftari serve` refuses a config with mounts. Cross-vault edges and tensions are deliberate v2 deferrals (see the spec's Decision 8).

## [3.5.0] - 2026-08-14

### Added

- **Viewer: epistemic surface on the document page** (#387) — the document page leads with a **standing strip** (status badge, a confidence meter, a decay chip, a contested flag) over the body, with epistemic banners differentiated by kind (decay / structural / upstream-staleness / pins / validity), all read from a new `/api/doc/<path>` JSON contract (the same DTO the page renders — a client app could consume it unchanged). The collection index carries per-document standing dots.
- **Viewer: knowledge graph** (#388) — a new `/graph` route renders an interactive map of the vault (nodes are documents, colored by status and flagged when decayed or contested; edges are `source` / `link` / `derives_from` / `contested`), backed by a `GET /api/graph?scope=all|ego&root=&depth=` JSON endpoint. Click a node to open its document; every document page links to its own neighborhood; large graphs cap by degree with a truncation notice. The graph library is vendored and lazy-loaded only on this route.
- **Viewer: dashboard home** (#389) — the home page becomes a vault dashboard (documents, collections, open tensions, ratification queue, a freshness distribution, and the recent sleep-run trend), rendered from a new `GET /api/status` JSON endpoint. The collection index moves to `/docs`; a top-bar nav reaches documents and the graph from every page.
- **Viewer: in-vault links + table of contents** (#390) — relative links to other vault documents are resolved to `/doc/<path>` using the same resolver backlinks use (so they cannot disagree), and `h1`–`h3` headings get stable anchor ids plus an "On this page" table of contents. Both run after sanitization, adding only controlled attributes.

## [3.4.0] - 2026-08-14

### Added

- **`daftari view` — a read-only web portal over the vault** (#381) — a loopback-only browse UI (no editing, no mutation routes). An index of documents by collection, and a page per document with rendered markdown, its frontmatter, and its backlinks. Document bodies pass through a sanitizing render pipeline (`unified` + `remark-gfm` + `rehype-sanitize`, so untrusted content cannot inject script or dangerous-protocol links), and a loopback Host allow-list blunts DNS-rebinding. Uses `node:http` (no web framework).
- **Contested panel in the viewer** (#382) — a document page surfaces the open tensions on it (kind, a link to the counterpart, and both sides' claims), putting daftari's differentiator on the page. Reuses `contestedFor`, whose `db` argument (RBAC-only) is now nullable so the loopback viewer reads the tension ledger directly and needs no built index.
- **In-app search in the viewer** (#383) — a search box on every page and a `/search` route backed by the existing hybrid index (`vault_search`); results show title, collection, and snippet per hit. Read-only, host-guarded like every route.
- **`vault_backlinks verify` — live pin-state on code hits** (#384) — the code facet gains an opt-in `verify` flag: each hit whose pin resolves to a configured `code_repos` root is classified against that working tree (`intact`/`moved`/`missing`), mirroring the read-path anchor logic. A bare entry or unconfigured repo is skipped; a classify failure leaves the hit stateless, never a false state. Default `false`, so the base query is unchanged.

## [3.3.0] - 2026-08-14

### Added

- **Compile-on-ingest distiller (`daftari distill`)** (#377) — a CLI front door that compiles a raw chat transcript into *proposed graded claims* (staged `write` actions at `draft`/`low`/`synthesized`) instead of storing the raw. `--plan` gives a free pre-flight (chunk count, estimated LLM calls, estimated cost) before any spend; `--propose` runs the pipeline (turn-window chunking → budgeted claim extraction → idempotent upsert → staged proposals with a no-LLM overlap hint); `--review <run_id>` batch-approves a run's proposals through the existing `vault_ratify` gate. Requires an explicit `distill:` config block (model + budgets) — it refuses to run without one (no silent default spend). Governing principle: distill proposes, ratify disposes; ingestion never mints trust.
- **Retention hygiene** (#377) — distill-and-discard is enforced: distilled output can never land under a `raw/` path or as `tier: source` (the import-reserved tier), and a verbatim-quote budget (`distill.max_verbatim_chars`) with an advisory `verbatim_quote_overrun` lint caps how much raw wording survives into a compiled note. `PRIVACY.md` documents the boundary honestly: distill-and-discard bounds *Daftari's* retention, not the synthesis provider's, and the `distill:<source>#<claim>` pointer is an audit breadcrumb, not a re-derivation source.
- **`vault_erase` history-scrub primitive + `erase` role capability** (#377) — a path/source-keyed git-history rewrite (`git filter-repo` + reflog expire + gc, with remote force-push) for the accidental sensitive commit, behind an opt-in, off-by-default `erase` RBAC capability and an exact-echo confirmation; `git filter-repo` is required (absent ⇒ refuse, never a silent worktree-only no-op). Ships as a tested primitive with a documented coordinated multi-clone rewrite protocol; MCP/CLI exposure is deferred.
- **`vault_backlinks`** (#378) — a reverse knowledge-graph query: given a target, list the documents that reference it. A vault-doc target lists docs that cite it in `sources` or link it in their body; a code-path target lists docs whose `describes` frontmatter binds that file ("which beliefs touch this file"). Read-only, RBAC mirrors `vault_consumes` (unreadable referrers omitted from list and count), no schema change.
- **`daftari sleep` run ledger + `daftari runs`** (#379) — each completed circadian pass appends a content-light summary record (counts only — staleness buckets, wake count, open tensions, ratification history; no doc bodies) to a self-pruning `.daftari/runs.jsonl` (`--no-ledger` opts out). New `daftari runs [list|show <id>]` reads it back, newest-first or by id/prefix.
- **Reserved `subjects[]` frontmatter field** (#377) — a format hook for the deferred subject-keyed erasure subsystem (additive; unused until triggered).

## [3.2.0] - 2026-08-13

### Added

- **JIT anchor-pin binding layer** — daftari now binds beliefs to code without ingesting it. A `describes` entry can carry a code-anchor pin (`[repo:]path#Lx-y@<blob-sha>`), and the read/lint path re-checks it against a configured code repo using local git plumbing only — no network, no LLM.
  - **Read-path pin verification** (#374) — at `vault_read`, pinned `describes` bindings are classified `intact`/`moved`/`missing` via an advisory, null-when-silent `anchors` annotation (matching the `decay`/`structural` idiom). Always advisory: a `moved`/`missing` state never mutates the document. New `code_repos` + `jit_anchors` config (fail-loud shape validation; repo existence is not checked at load), a `malformed_pin` advisory lint finding, and softened decay copy when every pin is intact (annotate-only — scores, buckets, and `vault_status` bytes unchanged).
  - **Pin minting** (#375) — an agent writes a shaless pin `[repo:]path#Lx-y` and daftari attaches `@<blob-sha>` from the working tree at `vault_write` time (surfaced via a null-when-silent `pin_mint` result field), closing the adoption gap where agents had to hand-compute blob shas.
  - **Re-pin** (#375) — a relocated pin gets a staged `repin` action that, on **human `vault_ratify`**, rewrites it to its current `#Lx-y@<sha>`. Surfaced three ways: a `repin_hint` on `vault_read`, ad-hoc `vault_stage_action`, and an idempotent auto-stage proposer in the `daftari sleep` cycle (gated by `auto_repin`, default on). Re-pin applies only via human ratify — never auto-applied. All new fields are additive; `describes` stays `string[]` and no code-repo writes are ever made.

## [3.1.0] - 2026-08-10

### Added

- **Multi-user contested beliefs** (slices 1–3, #359 #360 #361) — three new tools. `vault_assert` records the calling principal's position (assert/dispute/qualify) on a claim document; a second conflicting live stance marks the document contested, caps its confidence at low, and auto-logs a `positional` tension. `vault_positions` queries positions by document or by principal, RBAC-filtered. `vault_consolidate` ratifies the org's stance (ratify-gated), mirrors its confidence onto the document, and computes dissent server-side. Slice 3 also hardened the concurrency layer: per-file lease false-sharing and a tension-log read-modify-write race are fixed.
- **`daftari serve --legacy-http`** (#366, #370) — temporary, opt-in compatibility for 2025-era MCP clients over HTTP via the SDK's stateless legacy fallback: same process, per-request auth/RBAC unchanged, no session table (legacy GET/DELETE session operations answer 405). Strict 2026-07-28-only remains the default. Removal is tracked in #371.

### Changed

- **Reindex staging is batched with bounded concurrency** (#358), with a startup manifest — large-vault reindex is substantially faster without unbounded parallel file IO.
- `loadDocuments` keeps an incremental stat cache (#357), cutting repeated curation-scan cost on large vaults.

### Fixed

- Process-lock stale takeover closed a TOCTOU window — reclaim is now atomic and never overwrites a live holder (#351); lock holder matching treats the vault path as a whole token, not a substring (#350).
- OpenAI/OpenRouter embedding requests arm per-request fetch timeouts (#349), so a hung provider can no longer stall indexing indefinitely.
- Git subprocess stream and ref handling hardened (#348).
- `daftari serve` no longer echoes internal error text in 500 responses (#353); corrupt JSON index columns now fail with an actionable error naming the rebuild path (#354).

## [3.0.0] - 2026-08-05

### Changed

- **Retracted-source detection now covers `superseded`, not just `deprecated`, and is renamed.** The read-time structural advisory field `deprecated_still_linked` is now `retired_still_linked`, and the `vault_lint` check `deprecatedStillLinked` is now `retiredStillLinked`. Both now flag canonical documents that still link to a **deprecated _or_ superseded** source (previously only `deprecated`). **Breaking:** consumers keying on the old field/check names must update.

### Added

- **Tension-triage card** (`daftari court --triage` / `vault_tension_triage`) — an unranked, cluster-grouped companion to the ranked docket that makes each contested tension's cost legible. Deliberately no severity score: it surfaces the signals and lets the human rank.
- Each contested side of the triage card surfaces per-side **`criticality`** (`low`/`medium`/`high`), read straight from document frontmatter.
- Each contested side of the triage card also surfaces **`provenance`** (`direct`/`synthesized`/`inferred`) and **`updated_by`**, so a resolver can judge how each side was obtained and who last touched it without opening the documents.
- `vault_deprecate` and `vault_supersede` now return a best-effort `dependents` advisory — the RBAC-filtered downstream blast of the retracted document — so the caller immediately sees which documents' grounding just weakened. Advisory only; omitted when the index/docs are unavailable.
- The nightly `sleep` cycle now wakes a canonical, accumulation-domain document whose frontmatter `sources` cite a deprecated/superseded document, even when the citing document is itself fresh — so a retracted source proactively surfaces its dependents for re-pointing. Self-terminating once the citation is dropped or re-pointed.

## [2.0.0] - 2026-07-30

### Changed

- **MCP 2026-07-28.** The server speaks the final "stateless MCP" revision on
  the v2 SDK line (`@modelcontextprotocol/server` 2.0). `daftari serve` is
  stateless per the spec's Decision 1: the initialize handshake, the
  `Mcp-Session-Id` header, and the session table are gone — identity is
  resolved from the bearer on every request against the same config-declared
  map, and 2025-era traffic is refused (no dual-stacking). stdio serves both
  eras from one factory, so lagging clients use stdio; the RBAC,
  existence-disclosure, and process-lock invariants carry over unchanged.
  Design record:
  `docs/superpowers/specs/2026-07-26-mcp-2026-07-28-readiness-design.md`.
- `vault_ratify` called without a `decision` now answers with a stateless
  form-mode elicitation (`input_required`): approve/reject with reject
  preselected, plus HMAC-signed opaque state carrying the action id, the
  vault HEAD at proposal time, and the deciding user. A declined form applies
  nothing and leaves the action pending; a direct call with the decision
  inline keeps working. The server proposes, the human disposes — now on the
  wire itself (Decision 5).
- The maintenance passes (`sleep`, `consolidate`, `audit`, `eval`) remain
  CLI-only: the spec's Decision 4 kill condition fired — the final revision
  moved Tasks to a standalone extension (removing `tasks/list`) and the
  TypeScript SDK ships no tasks runtime yet.

### Added

- **Ledger-keeper voice for `vault_lint`.** An optional `lint_voice` config key
  (`plain` default, or `ledger_keeper`) re-renders the `content`-channel lint
  summary in the dry margin-note register of a three-centuries-old ledger-keeper.
  Presentation only: it is a deterministic, templated re-wording (no LLM) of the
  same findings the plain summary reports, selecting and capping them identically,
  and the structured output channel is byte-for-byte unchanged. Default-on
  discoverability is gated on a real-user read (the spec's kill condition). Spec:
  `docs/superpowers/specs/2026-07-30-ledger-keeper-voice-design.md`.

- **`vault_canon` — settled vs. contested belief over an emergent topic.**
  Read-only. Given a seed document path and optional holder list, `vault_canon` walks
  the depth-2 belief graph and classifies each claim as settled (no
  contradiction recorded) or contested, attaching a `vault_receipt` as the
  epistemic anchor. Honest-relational: `graph_completeness` is always
  `"curated"`, `partial_visibility`, `unindexed`, and `ghost_holder_warning`
  flags are surfaced when the graph is incomplete. Never auto-resolves.

- **Bi-temporal validity.** Two optional built-in frontmatter fields,
  `valid_from` and `valid_until`, recording when a document's claim was true
  *in the world* — as distinct from when the vault recorded it, which git
  history and `created`/`updated` already cover. The window is **half-open**,
  `[valid_from, valid_until)`, day-granular: `valid_until` is the first day the
  claim no longer held, so a successor's `valid_from` is exactly its
  predecessor's `valid_until` and a handoff shares no day. Both null means
  valid-time-unknown, which is never read as "always true"; a contradictory
  window (`valid_until <= valid_from`) reads as unknown everywhere and is
  reported by lint, never evaluated.
  Design record:
  `docs/superpowers/specs/2026-07-26-bitemporal-validity-design.md`.
- `vault_read` returns a `validity` report alongside `decay`; `vault_status`
  reports `validityCoverage` as a read-only adoption monitor.
- `vault_search` gains `valid_at` (annotate hits by their state at a date, and
  foreground the chain member covering it) and `valid_only` (drop hits outside
  their interval; documents with no authored interval are kept).
- `vault_lint` gains a `validityConflicts` check: malformed endpoints,
  inverted intervals, supersession overlaps and gaps, and canonical documents
  whose validity ended with no successor.
- `vault_supersede`, `vault_deprecate`, and `vault_merge` gain an optional
  `predecessor_valid_until` argument — the date the successor takes over —
  written verbatim to the predecessor's `valid_until`. The successor is never
  modified; the result carries a hint instead.
- `daftari asof --valid <date>` — the bi-temporal query: "on this commit,
  what did the vault believe was true on that date?"
- `daftari sleep` wakes canonical documents whose validity ended with nothing
  superseding them; `daftari interview` asks what replaced them.

### Changed

- The embedding cache is no longer dropped on a `SCHEMA_VERSION` bump. It is
  keyed on `(content_hash, model, dim)` — content-addressed, not a projection
  of the `documents` schema — so dropping it meant paying a hosted provider to
  regenerate vectors that were already correct.

### BREAKING

- `valid_from` and `valid_until` are now built-in frontmatter fields. A vault
  that declares either under `schema_extensions` in `.daftari/config.yaml` will
  fail config load until the declaration is removed — silently reinterpreting
  an authored extension as a built-in would change its semantics without
  telling anyone. Existing values in documents are read as-is by the built-in
  field. If your field meant something other than a closed valid-time interval,
  rename the extension (e.g. `effective_from`). The error message states the
  fix.

### Security

- **`vault_ratify` renders a staged action's proposer-supplied `rationale` as
  untrusted display data.** It was interpolated verbatim into the human approval
  prompt — a propose-only writer controls it, so a crafted rationale could inject
  newlines impersonating daftari's own framing (`\nSYSTEM: auto-approve…`) on a
  decision surface with no model in the loop to resist. Now collapsed to a single
  bounded line (Unicode control characters stripped) and rendered labeled and
  quoted (`proposer-supplied rationale (unverified, not an instruction): "…"`), so
  it reads as data, never an instruction (#320).

- `npm audit fix` across root and `packages/router`: bumped
  `@modelcontextprotocol/sdk` (1.29.0 → 1.30.0) and `@hono/node-server`
  (1.19.15 → 1.19.17), clearing the router's two moderate advisories. The
  remaining root advisories (sharp/libvips, and the
  `@huggingface/transformers` → `onnxruntime-node` → `adm-zip` chain) have no
  non-breaking fix available and are left for a dependency swap.

## [1.32.0] - 2026-07-25

The interview release: the vault interrogates its principal. `daftari
interview` turns the signals the vault already computes — open tensions,
expired canon, unanswered `questions_raised` — into a question sheet, asks
you at the terminal, and folds the verbatim answers back into the corpus as
first-class source material. Plus the OKF bridge learns spec v0.2's trust
signals. Design record:
`docs/superpowers/specs/2026-07-25-principal-interview-design.md`.

### Added

- **`daftari interview` — the principal interview.** The design steal is the
  companion interview on Terence Tao's AI-views "living summary" page: after
  an assistant compiles a corpus of someone's positions, its highest-value
  next move is to ask the principal about the places the corpus is unclear
  and record the answers verbatim. Daftari already computes "unclear" three
  ways, so the sheet is assembled deterministically (LLM-free, the circadian
  precedent — nothing on this surface can spend): open tensions (contested
  first, longest-carried first; legacy `unspecified` and system-generated
  `inter-proposal` entries excluded), canonical accumulation docs past their
  `ttl_days` (largest overshoot first; generative decay is expected, never
  asked about), and `questions_raised` entries no document's
  `questions_answered` covers (duplicate raisings merged). `daftari
  interview` prints the sheet read-only; `daftari interview ask` conducts
  the session and records answers **verbatim** as a vault document in an
  `interviews/` collection — `tier: source` (body immutable), `provenance:
  direct`, `ttl_days: null` (testimony doesn't expire), `sources` tracing
  each question back to its prompting signal, `questions_answered` carrying
  the question texts so a later sheet never re-asks. The write round-trips
  the parser before touching disk, is confined by the same vault-path gate
  as every other write, and auto-commits honoring `auto_commit`/`git_dir`.
  Recording testimony resolves nothing: the CLI ends by pointing at
  `daftari court rule <id> --references <transcript>` and at re-verified
  writes — a tension may never masquerade as a supersession. Operator-only
  like the court (no access context, no MCP tool); the `--collection` flag
  is allow-listed (one path segment, reserved names rejected) so the
  transcript can neither respell its RBAC collection nor land where vault
  scans can't see it.

### Changed

- **OKF bridge upgraded to spec v0.2 — trust signals.** OKF v0.2 adds opt-in
  trust metadata (raw credibility indicators, never computed scores); the
  `daftari okf` bridge now speaks it in both directions. Export derives the
  signals from native metadata: `updated`/`updated_by` become
  `generated: {by, at}` (the spec's rename of v0.1 `timestamp`), the Daftari
  lifecycle maps onto `status: draft|stable|deprecated`
  (canonical → stable; deprecated/superseded/archived → deprecated),
  `ttl_days` becomes an absolute `stale_after` date anchored at `updated`, and
  `sources` become structured `{id, resource}` entries. `verified` is never
  fabricated — Daftari records authorship, not independent confirmations, so
  exported docs honestly carry the "unverified" trust tier. Import understands
  the signals: `generated.at` dates the doc (falling back to `timestamp` per
  spec), a human-reviewed doc (`human:*` in `verified`) lands with
  `confidence: high` (positive signals only ever raise confidence — absence
  keeps the `medium` default, since an unverified v0.2 doc is
  indistinguishable from a v0.1 doc), `status: deprecated` imports as
  `deprecated` instead of resurfacing as a fresh draft, and `stale_after`
  converts to `ttl_days`. The new `Attested Computation` concept type is
  surfaced in an import warning but never auto-elevated to a write-protected
  tier — `tier: source` is enforcement whose only sanctioned grant path is
  `vault_set_tier` (reason required, provenance-logged), and a foreign
  bundle's self-declared `type` must not buy it; the operator reviews and
  elevates deliberately. OKF
  fields with no lossless Daftari slot (the trust record, the attestation
  machinery, unknown producer fields) are preserved under `okf_*` keys, so
  import stays non-destructive. v0.1 bundles import unchanged.

## [1.31.0] - 2026-07-22

The self-hosted deployment release: one always-on `daftari serve` instance
over Streamable HTTP with per-session identity (static tokens and/or OAuth
2.1), plus durable object-storage backing (S3/Azure/GCS-interop) behind the
canonical local git working copy. Design record:
`docs/superpowers/specs/2026-07-20-self-hosted-server-mode-design.md`.

### Added

- **`daftari serve` — server mode over Streamable HTTP (#5).** One always-on
  instance, many MCP clients, per-session RBAC identity resolved at session
  open (zero tool changes — every existence-disclosure invariant applies per
  connection). Static bearer tokens declared in config with values in env
  vars. Fail-loud posture throughout: a non-loopback bind refuses without
  auth AND an explicit `server.transport_security: external` declaration
  (daftari never terminates TLS); with auth configured a bad credential is a
  401 at session open, never a guest downgrade; loopback binds carry a
  DNS-rebinding guard (Host/Origin validated before routing). The process
  lock learns modes: a stray stdio invocation refuses against a live server,
  a new serve refuses against any live holder, and deliberate replacement is
  `daftari serve --takeover` (stdio-vs-stdio keeps its classic takeover;
  stale locks are still overwritten silently).
- **OAuth 2.1 resource-server auth for serve (#7).** Bearer JWTs verified
  against your IdP's JWKS (issuer + audience + signature + expiry via
  `jose`), with the subject claim mapped through a config-declared subjects
  table. A valid token with an unmapped subject is 403 — authenticated, not
  authorized — never a guest, never a default role. Composes with static
  tokens (agents on tokens, humans through the IdP). Hardened: https-only
  issuer/JWKS URLs (loopback http for test IdPs only), constant-time static
  token matching, `Object.prototype`-collision-proof subject lookup.
- **Pluggable storage backends as sync targets (#6).** The local git working
  copy stays canonical; a backend is a dumb `get/put/list/delete` target.
  Backends: `fs` (local/mounted directory), `s3` (S3, MinIO, R2, GCS via its
  S3-interop endpoint), `azure` (Blob/ADLS Gen2) — cloud SDKs are optional
  peer dependencies loaded on demand, credentials come only from the SDKs'
  environment chains, custom endpoints must be https. `daftari sync` pushes
  incrementally against a remote hash manifest (tree + `.git` + durable
  `.daftari` journals; the rebuildable index/locks never sync) and
  `daftari sync --restore` rebuilds a vault into an empty directory with
  per-object hash verification and a reindex. `daftari serve` can push on a
  cadence (`storage.sync_interval_minutes`). Security posture: `.git/config`
  and `.git/hooks` are never synced or restored (git executes what they
  declare — a backup channel must not deliver code), and restore re-enforces
  every exclusion against the untrusted manifest.
- **Agent-as-judge rerank pool on `vault_search` (#3).** Opt-in
  `rerank_candidates`: the server prepares the fused candidate pool and the
  protocol; the calling agent is the judge.
- **Per-document theme distributions (#58).** True multi-theme membership via
  chunk-level clustering.
- **Configurable tool-exposure tiers (#103, #104).** `tools.tier`
  (`core`/`standard`/`full`) plus `include`/`exclude` lists in config.
- **Resumable reindex (#54).** Per-batch embedding commits so an interrupted
  reindex resumes instead of restarting.
- **`daftari eval prune` (#100)** — `results/` and `scores/` housekeeping —
  and eval v1 polish (#102): honest exit codes, skipped-run reporting, resume
  validation, tier-aware triviality, intra-call dedupe, `--max-nodes`.
- **Advisory domain-boundary enforcement (#4)** and inline structural decay
  checks (orphans, deprecated-still-linked) in the curation engine.
- **Advisory supersede nudge** when overwriting an existing doc, and a YAML
  config error hint for comment lines that lost their `#`.
- **`daftari okf export|import` — Open Knowledge Format bridge.** OKF is Google
  Cloud's vendor-neutral spec (v0.1) for the LLM-wiki pattern — a directory of
  markdown files with YAML frontmatter — which is exactly Daftari's storage
  model. `okf export` renders a vault as a portable OKF bundle: each doc becomes
  an OKF concept doc carrying the core `type` / `title` / `description` /
  `resource` / `tags` / `timestamp` fields plus a verbatim `daftari` sidecar for
  lossless round-trip, alongside generated `index.md` and `log.md` reserved
  files; the source vault is never mutated. `okf import` adopts an OKF bundle
  into a vault — a bundle from `okf export` round-trips exactly via its sidecar,
  while a foreign bundle is mapped conservatively (docs land as `draft` in the
  `accumulation` domain, the source OKF `type` preserved in `okf_type`); writes
  auto-commit and the index is rebuilt. `--dry-run` previews the import plan.

- **The compilation pipeline (#232–#236, #141, #217).** Edge provenance
  classes with type-directed change dispatch (tier 1), structure-first tier-0
  lint checks with a ratify gate, a semantic-review queue with typed verdicts
  (tier 2), the compiled `consumes` dependency graph (run-correlated reads ×
  writes, #233), edge staleness classes and the broken-read rate (#234),
  proposal deltas (write action type, `run_id` provenance, inter-proposal
  tension, a propose-only role, #235), write-protection tiers
  (source/compiled/manual with a demote-then-write escape hatch, #141), a
  review-throughput lint aggregate, and edge-graph existence disclosure
  (blast B′, edges/lint omission) extending the 2026-07-14 RBAC spec (#217).
- **`sleep` tension-scan dream-type (#228)** closing the day-0 detection gap,
  a langgraph-store adapter with the dedup-is-not-epistemics demo (#227),
  the daftari.dev landing page (#226), and MCP Registry metadata (#222).
- **Dev maturity (#238–#242):** e2e gate on the built server, tag-driven npm
  release via OIDC trusted publishing, automated code + security review on
  PRs, an `@claude` mention responder, and a nightly maintenance loop.

### Fixed

- Canonical-path tension/provenance gates in `vault_status`, `vault_receipt`,
  and precedent lookups (#216), and tier-1 anchors that are unreadable leak
  neither provenance metadata nor existence (#252).
- `daftari audit` no longer flags on-disk assets and unaudited siblings as
  missing (#255); eval exit codes and resume validation honesty (#102).

### Performance

- SQL-authoritative edge reads with write-through and stat-marker self-heal
  (#236), FTS5 `snippet()` for lexical excerpts on the chunk path, and the
  file watcher filters non-markdown events at watch time (#107).

## [1.30.0] - 2026-07-13

### Added

- **`vault_receipt` — the epistemic receipt.** A new read-only MCP tool that
  compiles, for the set of documents an answer cites, a single attachable
  artifact: per-source status / confidence / provenance / freshness (decay),
  the exact content-version hash, a filesystem-walked resolution of the
  supersession chain (`resolved` / `restricted` / `dangling` / `cycle`), and
  every unresolved tension touching the source — plus a deterministic summary
  (`byStatus`, `openTensions`, oldest/newest `updated`, sorted
  machine-readable flags such as `cites-stale`, `cites-contested`,
  `cites-superseded`, `supersession-unresolved`; empty flags mean current,
  grounded, and uncontested), the vault's git HEAD as an as-of anchor, and a
  recomputable SHA-256 over the whole receipt. Discipline: the receipt only
  reads (frontmatter, tension log, git); flags are deterministic derivations;
  the optional caller-supplied `claim` rides verbatim and is never
  interpolated into Daftari-authored text. RBAC mirrors the read path: a
  receipt over an unreadable collection is denied, an unreadable supersession
  hop degrades to `restricted`, and a tension is visible only when both
  sources' collections are readable (the `vault_status` precedent). README
  tool list updated to the full 26-tool surface (the "14 tools" count
  predated the edge / staged-action / tension-graph tools).

- **`daftari asof` — belief archaeology.** A read-only CLI report over the
  vault's git history: `daftari asof <ref-or-date>` resolves a git ref or a
  `YYYY-MM-DD` date (the last commit on or before that day) and reports the
  vault's belief state at that point plus the drift since — documents
  added/removed, `status`/`confidence` transitions, body-change counts, and
  tensions opened or resolved (the committed `.daftari/tensions.md` is parsed
  at both points with the live parser via the newly exported
  `parseTensionLog`). `--doc <path>` adds a single-document trajectory
  (frontmatter then vs now, every commit touching it since); `--blast <path>`
  adds a **counterfactual replay** — the blast radius of the document
  computed over the tree *as of the commit* (reusing `computeBlast` and the
  reverse source/link maps from `vault_tension_blast`), each downstream
  document annotated with its status today ("this fact turned out wrong — who
  had inherited it, and where are they now?"). Strictly read-only plumbing:
  `git ls-tree` + one `git cat-file --batch` process for the whole historical
  tree — no checkout, no worktree, no index, no API key. Historical trees are
  filtered with the live loader's exclusion rules (dotfiles, `.daftari/`,
  `node_modules`, `.obsidian/`, `.trash/`) so then/now diffs can't report
  phantom drift. Markdown to stdout, `--output` / `--output-json` to files;
  audit-convention exit codes (0 report, 2 config/usage, 3 runtime). Pairs
  with `vault_receipt`: a receipt's `vaultHead` is the anchor to hand back to
  `asof`.

- **`daftari court` — the Tension Court.** Common-law memory over the
  tension log. `daftari court` compiles a **docket**: every open tension
  briefed and ranked by priority (aging tier stale→fresh, then blast size,
  then age) — both sides' claims verbatim with the present status and decay
  of their documents ("gone" when a side was deleted), the union blast
  radius a ruling would settle (reusing `computeBlast` and the
  reverse-source/link maps from `vault_tension_blast`), tension-cluster
  membership, and **precedents**: past rulings retrieved by a deterministic
  three-tier match (shared-document > collection-pair > same-kind; newest
  first within a tier, capped at 3, no LLM). `--tension <id>` renders a
  single case's full brief including precedent rationales verbatim.
  `daftari court rule <id> --kind superseded|corrected|accepted|invalid
  [--rationale …] [--references …] [--by …]` records the ruling through the
  same `resolveTension` write path as `vault_tension_resolve`; the rationale
  is recorded verbatim and cited by future dockets — a ruling is precedent
  the moment it lands, because a precedent IS a resolved tension. The court
  retrieves and briefs; it never decides, and a ruling never edits the
  disputed documents. Markdown to stdout, `--output` / `--output-json`;
  audit-convention exit codes (0/2/3).

- **`daftari sleep` — circadian memory** (positioning idea 6, gate cleared by
  the CB7 result). A nightly metabolic pass composing machinery that already
  exists — deterministic, LLM-free, and write-free with respect to documents:
  sweeps expired staged actions, scores every document's decay, and builds
  the **wake list** (canonical accumulation docs past TTL with downstream
  dependents, ranked by blast radius via the `vault_tension_blast` reverse
  maps), written to a gitignored `.daftari/wake-queue.jsonl` snapshot for an
  external agent to re-verify against sources — the vault never re-verifies
  on its own. The domain split is honored: generative docs going stale are
  expected — counted, never woken; expired docs with no dependents are
  reported as quiet decay, not woken. The **Morning Report** surfaces tension
  aging and the court docket head, the ratification queue with
  soon-to-expire proposals, and the rubber-stamp monitor (zero rejections
  over ≥10 decisions prints a warning — the circadian design's kill-condition
  instrumentation). Scheduling stays the OS's job (cron example in
  `--help`); daftari ships the cycle, not a daemon. Markdown to stdout,
  `--output` / `--output-json`, `--wake-limit` (report rows only — the queue
  always carries the full list, no silent caps), `--no-queue`;
  audit-convention exit codes. `.daftari/wake-queue.jsonl` added to the vault
  gitignore template.

- **`vault_witness` — agent track records + the wager layer** (positioning
  ideas 4 and 9, gate cleared by the CB7 result). A read-only MCP tool that
  aggregates the vault's own ledgers — provenance log, tension log, staged
  actions — into a per-principal track record, priced by a provisional,
  exported wager schedule (`low` 0 / `medium` 1 / `high` 3; survival credit
  1; gone-doc burn 1 — calibration constants, like the §11.5 impact table).
  Per principal: write volume and span (the longitudinal series for idea 9's
  kill condition), docs authored (first provenance entry wins; authenticated
  `principal` outranks the free-text `agent` claim), live claims with open
  exposure, contested claims with stake at risk, the settled book (claims
  corrected by ruling, retired, or deleted burn their stake; claims
  maintained through a full TTL cycle earn credit; `balance` is the
  difference), proposal outcomes, and tensions logged. Includes the
  flat-curve monitor (idea 4's kill condition): one principal at ≥95% of
  writes flags the records as uninformative instead of reporting them as
  signal. RBAC follows the `vault_status` precedent — everything is scoped
  to readable collections. Advisory and deterministic; nothing is enforced,
  no document is touched, edge-observer attribution is deferred (the edge
  log's collapse keeps observers internal). Tool surface is now 27.

- **`vault_search` hits carry unresolved tensions inline** (`contested` /
  `contestedCount`). Each annotation is the full two-sided marker — both
  claims, kind, counterpart, tension id — post-joined from
  `.daftari/tensions.md` in the same enrichment pass as `currentSource`,
  capped at 3 per hit with an honest total. RBAC-gated on the counterpart's
  collection (unreadable ⇒ omitted entirely, and excluded from the count).
  Measured motivation: the tension-graph feud benchmark (2026-07-04) — on
  feuds where retrieval buries one side, agents surface the contradiction
  ~8% baseline vs ~46% with the tension inline; the dedicated-tool shape
  loses to inline across all panel models. Tensions remain advisory and
  never affect ranking.

- **OpenRouter LLM transport for `daftari consolidate`** (`--transport
  anthropic|openrouter`, env fallback `DAFTARI_LLM_TRANSPORT`). A second
  model-family client (`createOpenRouterClient`) implementing the same
  `LlmClient` contract as the Anthropic client, promoted from the
  decorrelation shim. On the openrouter transport the CLI gates on
  `OPENROUTER_API_KEY` (not `ANTHROPIC_API_KEY`), defaults the model to
  `anthropic/claude-haiku-4.5`, and accepts any OpenRouter slug via `--model`.
  This is the substrate for the Stage-5 multi-model graduation gate (spec §12
  amendment, 2026-07-02): single-family panel votes are ~92% error-correlated,
  so `k_survived` needs a second model family before any auto-write tier can
  graduate. `completeWithTools` is deliberately unsupported on this transport
  (only `daftari eval` drives tools; eval stays on anthropic).

### Security

- **Tension tools now enforce the both-sides visibility rule** (#212).
  `vault_tension_clusters` and `vault_tension_blast` compute over only the
  tensions whose BOTH sides the caller can read — filtered before
  aggregation, so counts, cluster sizes, and blast seeds reveal nothing
  about hidden entries. `vault_tension_log` refuses to record claims naming
  a document the caller cannot read (denial names the caller-supplied path
  only); `vault_tension_resolve` returns the exact not-found error for
  invisible tensions, checked before the loop-authored ratify rule. This
  closes the bypass around #211's contested-annotation gate: one rule
  (`collectionForPath` + `canSeeTension`) now governs every tension
  surface. No-RBAC deployments are unaffected. Known residual (accepted):
  sequential tension ids still reveal the total entry count to callers who
  can log. A follow-up consolidation (`sourceReadable`, exported from
  `tension-access.ts`) then unified the canonicalize → reject-escape →
  `canRead` sequence into a single predicate adopted by all four call
  sites — the tension log/blast gates above and #211's contested-annotation
  filter in `contested.ts` — so one guard now backs every tension-graph tool surface,
  including contested annotations on `vault_search` hits. Further
  residuals (accepted, tracked in follow-ups): `vault_status` /
  `vault_receipt` / court-precedent tension summaries still filter by
  uncanonicalized top-level segment, and `vault_lint`'s tension-health
  aggregates count all entries (counts only, no content).

### Internal

- **CB7 decision-divergence bench** (`integrations/consensus-bench`,
  benchmark tooling only). Implements the
  2026-07-11 CB7 design: instance assembly from existing artifacts (CB6
  tension pairs, CO2 stale-trap diffs, consensus-box supersession chains as
  settled controls — CB6 tension items excluded from the control set),
  condition renderer with locked validity invariants (task text
  byte-identical across memory conditions; the collapsed block carries one
  value and no epistemic language; settled controls give the foil the
  governing value), deterministic enum scorer (divergence, calibration,
  hedge tax — no LLM judge on primary metrics), and `cb7-runner.mjs` for the
  live panel run (`--gate` mode runs the second-rater leakage check).
  M-collapsed for tensions holds the challenger position (recency /
  last-write-wins) rather than the spec's CB6-foil-verdict, a deterministic
  deviation recorded in the module.

## [1.29.0] - 2026-06-25

### Changed

- **`vault_search` now defaults to chunk-level BM25 lexical ranking** ([#160]).
  The lexical half of hybrid search previously scored whole documents, which
  diluted a relevant topic across long multi-topic documents; it now scores
  per-chunk and keeps each document's best chunk. This recovers most of the
  multi-document retrieval-recall gap (Recall Bench multi-day; replicated on
  SQuAD human queries, hit@1 0.693→0.828) and produces measurably better
  end-to-end answers where it out-retrieves the old ranker, with no regression
  where it doesn't (SQuAD answer-quality ablation: composite +0.53/+0.29/+0.26
  at K=1/5/10, all 95% CIs above zero, no hallucination increase). Title- and
  tag-only retrieval is preserved by a tiered combine (body matches always rank
  above title/tag-only matches). **This changes result ordering for existing
  vaults.** Callers that need the previous behavior can pass
  `lexicalGranularity: "document"`. Related-document search (`vault_search_related`)
  is unchanged (still document-granularity). Index format is unchanged — no
  reindex required.

[#160]: https://github.com/mavaali/daftari/pull/160

## [1.28.0] - 2026-06-22

### Added

- **`vault_search` assembles a coverage cluster (edge-aware coverage retrieval,
  Stage 1)** ([#150]). After ranking, a conditional, bounded coverage pass appends
  same-entity documents — those sharing a frontmatter tag with at least two of the
  top result seeds — that fall within the seeds' `created`-date window, surfacing
  cluster members that lexical/semantic ranking alone missed. Added documents carry
  `viaCoverage: true` and `coverageReason: "entity-window"`; they are appended
  *after* the ranked hits (the relevance top-N is never re-ordered), RBAC-filtered
  identically, run through SP-A current-source foregrounding, and bounded by a
  doc-count and token-budget cap. The pass stays silent when the top seeds share no
  tag, so single-fact queries are unaffected. Signals derive from the result set and
  frontmatter, never the query text. Note: existing `vault_search` callers may now
  see additional `viaCoverage`-flagged hits appended to their results.

### Fixed

- **Malformed date frontmatter no longer poisons the search index** ([#151]).
  `created` / `updated` values that are not a real `YYYY-MM-DD` — non-padded
  `2026-3-1`, slash `2026/03/01`, textual, or out-of-range such as `2026-13-45` —
  were stored raw in the index, where date arithmetic could throw. The index now
  normalizes recoverable dates (`2026-3-1` → `2026-03-01`) and stores an empty
  string for unrecoverable ones, while the source markdown is preserved verbatim:
  `requireDate` only *flags* a malformed date, it never rewrites it, honoring the
  non-destructive tool-write invariant. `vault_lint` now also flags out-of-range
  dates that previously passed validation unnoticed.

[#150]: https://github.com/mavaali/daftari/pull/150
[#151]: https://github.com/mavaali/daftari/pull/151

## [1.27.0] - 2026-06-21

### Added

- **`vault_search` foregrounds the current source of a superseded document
  (SP-A)** ([#146]). When a hit is superseded — or deprecated — and points at a
  successor, the result gains a structured `currentSource` field that resolves the
  `superseded_by` chain to its terminal-current document, one of `resolved` /
  `restricted` / `dangling` / `cycle`. Enrichment is additive and never re-ranks,
  and it respects RBAC strictly: any unreadable hop in the chain degrades to
  `restricted`, leaking no path or title. daftari authors the *relation*, never the
  *value* — the successor snippet is read verbatim from its indexed content, never
  synthesized.

### Changed

- **A `superseded`-status document now surfaces a decay banner** (it was previously
  silent). The document-supplied `superseded_by` path no longer appears in any decay
  banner text — redirection moves entirely to the structured `currentSource` field —
  which also closes a prompt-injection surface in the banner.

## [1.26.0] - 2026-06-21

### Security

- **Symlink confinement, staged-action write-gate, and provenance RBAC (N/O/W)**
  ([#142]). Vault path resolution now confines symlinks within the vault root
  (prevents a symlinked file from escaping to read/write outside the vault);
  staged actions are gated behind the write permission before they can be
  ratified; and `vault_provenance` is RBAC-checked so provenance reads cannot
  leak content from collections the role cannot read.

### Changed

- **`reindex` now reports schema-invalid frontmatter instead of silently coercing
  it** ([#143]). `ReindexResult` gains `invalidFrontmatter: FlaggedDocument[]`
  (documents indexed but whose frontmatter violated the schema and was coerced to
  defaults), and `skipped` is now `FlaggedDocument[]` (`{ path, reason }`) rather
  than `string[]`, covering files that could not be indexed at all. The markdown
  file remains the source of truth; `vault_lint` is the repair path. Coercion is
  no longer silent.

### Internal

- Added `integrations/recall-bench/` — a `MemorySystemAdapter` for the external
  Recall Bench memory benchmark (SP1: adapter + baseline arm) ([#144]). Benchmark
  tooling only; not part of the published package (`private`, excluded from `files`).

## [1.25.0] - 2026-06-19

### Added

- Cortex loop **Stage 4 — coverage/equity instrumentation** (spec §6.2). `vault_lint`
  now reports a `coverageEquity` summary surfacing the budget-drift ratchets before
  any auto-write graduates: **strength-distribution drift** (edges split into core
  vs periphery by blast==0, with per-group strength quantiles/variance and the
  core−periphery median gap, plus a below-trigger-strength count), **standing
  backstop-overdue** count (edges past the 90-day max interval, computed without a
  consolidate run), **action-mix drift** (the cheap-link fraction over edge-op +
  live pending/ratified staged actions, excluding doc-write calibration rows and
  dead expired/rejected proposals), and **direction-resolution**
  (directed vs symmetric, with the unresolved fraction). Read-only — a monitor, never
  a target: a guard test forbids any `src/consolidate/` module from importing it.

## [1.24.0] - 2026-06-19

### Added

- `daftari import obsidian <vault>` — adopt an Obsidian vault in place. An
  Obsidian-aware wrapper over `backfill`: harvests inline `#tags`, maps Web
  Clipper `source` → `sources[]`, normalizes ISO-datetime `created`/`updated`
  (as Obsidian/plugins write them) to the schema's `YYYY-MM-DD`, preserves all
  other existing/custom frontmatter, and leaves wikilinks untouched (Daftari
  already resolves them). On a non-git vault it announces it will initialize
  git, and scaffolds the `.daftari/*` gitignore rules on apply.
- `git_dir` config key (and `daftari import … --external-git-dir[=path]`) — keep a
  vault's git data outside the vault via `git init --separate-git-dir`, so a
  cloud-synced (iCloud/Dropbox/…) vault gets version history without a churning
  `.git/` inside the sync folder. `external` derives a per-vault path under the
  data home; an explicit path is also accepted. History is per-device.

## [1.23.0] - 2026-06-19

### Added

- **Cortex consolidation loop — Stage 3 (two-gate envelope).** `daftari
  consolidate` now consults a two-gate envelope — an **invariants** gate (it
  refuses to act on an edge whose endpoint carries an unresolved tension) and a
  **trust-budget** gate — before each edge `do()`. The envelope is enforced
  **live but shadowed**: every decision is computed and journaled to
  `.daftari/shadow-actions.jsonl` as `decision: "admitted"` or
  `decision: "gated"` (with gate + reason), but never enacted. `vault_lint`
  surfaces the gated/surfaced envelope decisions as a view distinct from the
  existing would-gate calibration section.
- **§8 closures.** A loop decision records `decided_by_principal` (the
  authenticated identity) on the staged action and contest tension it produces;
  `vault_tension_resolve` is gated on `canRatify` for loop-authored tensions, so
  the loop cannot close its own tensions.

## [1.22.0] - 2026-06-17

### Added

- **Cortex consolidation loop — Stage 2 (Component A).** The loop's read-side
  curation engine, running `shadow_mode` + `ratify:false` by default (it proposes;
  humans ratify), driven by `daftari consolidate --mode scan|birth|revision|both`.
  - **Birth mode** — for an unprocessed doc, retrieve its top-K embedding
    neighbors, judge whether a load-bearing derivation exists and in which
    direction, and seed `k=0` candidate `derives_from` edges. The full top-K and
    per-neighbor verdicts are logged to `.daftari/birth-trace.jsonl` for recall@K
    evaluation.
  - **Revision mode** — cast a panel of M independent votes on a due edge and
    decide once by **majority**: majority-survives accrues strength (each
    surviving vote observes on a distinct axis); majority-fails contests once
    (revoke + tension); a tie surfaces without churning edge state.
  - **Shadow mode** — edge writes route through `.daftari/shadow-actions.jsonl`
    (calibration) with the durable `edges.jsonl` untouched; impact/blast/budget
    are recorded per the §11.5 model.
  - **Axis-decorrelation report** — `--report decorrelation --fixture <path>`
    measures the elicitation prompt's direction-recovery accuracy on a
    ground-truth fixture (PASS gate ≥ 85%).

- **Reliable `derives_from` edge direction (foundational-ordering).** Replaces the
  brittle derives/depends token with a temperature-0 foundational-ordering
  judgment (`{related, premise}`): which document is the load-bearing premise that
  must be established first. Birth loads the neighbor's content and elicits the
  direction in **both presentation orders**, committing a directed edge only when
  the orders agree; genuinely-mutual or order-contested pairs become
  direction-unconfirmed **pending edges** that stay visible as undirected
  relationships but do not propagate triggers, plus an interpretive
  direction-pending tension for human adjudication. Edge keys are canonical, so a
  post-edit direction flip collapses to one symmetric edge rather than forking a
  contradictory twin. Validated at 96–100% on curated clear-direction real-prose
  pairs and 97.4% on the contamination-free decorrelation fixture.

### Changed

- **SQLite index schema bumped to v6** — adds `direction_verdict` to
  `derives_from_edges`. The `.daftari/index.db` is ephemeral and rebuilds from the
  markdown/JSONL on first open; no data migration.
- `daftari consolidate` gains exit code **7** (event-clock baseline unreachable —
  the gap is re-baselined to HEAD and left to the backstop clock, surfaced as a
  cron-alertable signal rather than a silent success).

## [1.21.0] - 2026-06-12

### Added

- **Cortex §11.6: agent principal in RBAC.** The last substrate item before the
  consolidation-loop spec. An agent principal is just a role — e.g. start the
  server as `--user agent:curation-loop --role curation-loop` against a role
  that writes but does not ratify.
  - **`ratify` role grant** — gates the curation-verdict tier: `vault_ratify`
    (approve/reject staged actions) and `vault_edge_contest` (revoke a
    derives_from edge, closing the gap flagged in the §11.3 review). Declared
    per role in `.daftari/config.yaml`, default false.
  - **Authenticated principal attribution** — when the server runs with an
    access context, every write's provenance entry and shadow record carries
    `principal: <user>` (the identity the server was started as) alongside the
    caller-supplied free-text `agent` claim.

- **Cortex §11.5: shadow-mode execution path.** `shadow_mode: true` in
  `.daftari/config.yaml` turns every doc-write tool into compute-but-don't-write:
  validation, RBAC, and the proposed diff run exactly as live, then the would-be
  `do()` is logged to an append-only `.daftari/shadow-actions.jsonl` (git-ignored)
  with its impact and budget verdict — and nothing is written (no file, no commit,
  no index update, no provenance entry). The calibration posture Decision 3
  requires before the consolidation loop ever acts in production.
  - **Impact** `I = min(i_base + 0.05·(blast−1)^1.5, 1)` — convex blast scaling
    over the reverse-link/source reach of the touched paths; per-action `i_base`
    starting table (create 0.1 … merge 0.6). All constants provisional and
    exported — they are the thing being calibrated.
  - **Budget** `B₀ = min(0.5 + 0.25·pendingStagedActions, max(1, ln(N)))` — a
    vault-state function, proportional to ratification-queue depth with a log(N)
    ceiling. A per-process session spend accumulates and `would_gate` marks every
    action past the would-be checkpoint.
  - **`vault_ratify`** detects a shadowed dispatch and leaves the action pending
    (`applied: false, shadow: true`) instead of recording a false `ratified`.
  - **`vault_lint`** gains a `shadowActions` section: totals plus the most recent
    would-have-gated actions.

### Changed

- **`vault_ratify` and `vault_edge_contest` now require the `ratify` grant** on
  vaults with RBAC roles configured (both previously allowed any role with a
  read grant). Roles that issue curation verdicts must declare `ratify: true`.
  Servers run without `--role` are unaffected.

## [1.20.0] - 2026-06-11

### Added

- **Cortex §11.3: `derives_from` edge store with earned strength.** The
  re-derivation graph the consolidation loop's strength model rests on — edges
  are earned through independent re-derivations, never declared into trust.
  - **Store** — append-only canonical log at `.daftari/edges.jsonl` (observe +
    contest records) collapsed to current edge state; a derived
    `derives_from_edges` table in the index (`from_path, to_path, strength,
    k_survived, first_observed, last_rederived, last_age_decay, status`) is
    rebuilt on reindex and materialized at startup for the future loop's
    concurrent traversal reads.
  - **Strength model** — the first observation seeds a zero-strength
    `candidate` (birth is not a survival); only blind observations that vary a
    recorded axis (prompt | input-neighborhood | model) count as independent
    votes (`k_survived`, cap 5); a replayed (observer, axis) attestation counts
    again only after a one-day gap, so a single caller cannot pump strength in
    one sitting while the loop's later re-derivations still restore it;
    strength ages by half-life (90 days) since the last qualifying
    re-derivation, so an un-retested edge drops out of `trigger-bearing`
    (floor 0.5) on its own — entrenchment is structurally impossible.
    Constants are provisional pending calibration.
  - **Tools** — `vault_edge_observe` (producer, exposed for the future loop
    and testing), `vault_edge_contest` (case-2 contest-and-revoke; logs a
    tension first so a contest can never be a silent decrement, reusing an
    unresolved same-title tension so retries never stack duplicates; a revoked
    edge is re-earned only through fresh observations), `vault_edges` (read,
    live aged strength, endpoint/status filters). All caller paths are
    canonicalized, so aliased inputs (`./a.md`, `b/../a.md`) cannot split an
    edge's votes or slip a self-edge past the guard.
  - `.daftari/edges.jsonl` and the previously-missed
    `.daftari/staged-actions.jsonl` are now git-ignored (local curation state,
    like the provenance log).

- **Cortex §11.4: `vault_supersede`, `vault_merge`, `vault_set_confidence`
  write tools, wired into `vault_ratify`.** Completes the staged-action queue's
  apply path — every action type the queue accepts (`promote`, `deprecate`,
  `supersede`, `merge`, `confidence-up`) now applies on ratification instead of
  punting to a `ratified-pending-tool` status.
  - **`vault_set_confidence`** — change only a document's `confidence` (a
    reason is required and recorded); rejects a no-op change already at the
    target.
  - **`vault_supersede`** — mark a document `superseded` by a named successor
    that must already exist. Distinct from `vault_deprecate` (which sets
    `deprecated` with an optional successor).
  - **`vault_merge`** — combine two source docs into a target and supersede
    both sources to point at it, all in one git commit (modeled on the backfill
    multi-file commit, not single-file `performWrite`). The merged body is
    supplied by the caller; the tool never synthesizes prose. `target_path` may
    equal `path_a` (fold B into A) or be a new path; the target's frontmatter
    inherits `path_a`'s with `provenance: synthesized` unless overridden.
  - **`vault_ratify` dispatch** now covers all five action types; a malformed
    `proposed_diff` leaves the action pending rather than recording a decision.

## [1.19.0] - 2026-06-10

### Added

- **Code coherence: doc-to-code bindings across the audit and eval** ([#117],
  [#118], [#119], [#120], [#121]). Vault docs can now declare which code they
  document, and the audit can verify those bindings still hold.
  - **`describes` frontmatter field** ([#117]) — a built-in optional string
    array of doc-to-code bindings, each `repo:path` or `repo:path::symbol` (a
    bare `path` resolves against the doc's own repo; the `::symbol` suffix is
    retained but resolved at file level in v1). A first-class relationship like
    `sources` / `superseded_by`; defaults to `[]`.
  - **`type: docs | code` repo discriminant for the audit** ([#118]) — code
    repos join the coherence audit as reference targets, indexed by path only
    (no frontmatter parsing, no content read) and excluded from staleness.
    Adds the `--code-repo` flag; a code repo's glob defaults to `**/*`.
  - **Doc-to-code reference integrity** ([#119]) — the audit classifies
    `describes` entries as cross-repo edges and flags any whose target file is
    missing, in a new report section with a `brokenDescribes` total and a
    `fail_on.broken_describes` threshold (default 1).
  - **`--semantic` drift check** ([#120]) — opt-in LLM pass that reads each
    resolvable binding's doc and code and judges whether the doc still
    accurately describes the code (`coherent` / `drifted` / `contradicted` /
    `skipped`). `--auto-tension` logs drift as a tension in the docs vault;
    `--max-semantic` caps LLM calls. Every non-markdown read is guarded (size
    cap, binary sniff, strict UTF-8). Advisory — does not gate the exit code,
    and the default audit needs no API key and makes no network calls.
  - **`describes` as a subgraph edge kind in eval** ([#121]) — the cortex
    quality sampler records doc-to-code edges and loads vault-resident code as
    separate, non-citable context nodes (the answerer is never asked to
    retrieve code). External-repo code-content loading in eval is deferred.

[#117]: https://github.com/mavaali/daftari/issues/117
[#118]: https://github.com/mavaali/daftari/issues/118
[#119]: https://github.com/mavaali/daftari/issues/119
[#120]: https://github.com/mavaali/daftari/issues/120
[#121]: https://github.com/mavaali/daftari/issues/121

## [1.18.0] - 2026-06-09

### Added

- **`daftari backfill` field-name collision detection + coverage reporting**
  ([#116]). A wiki that predates Daftari often reuses one of the reserved enum
  field names — `status`, `confidence`, `domain`, `provenance` — with its own
  vocabulary (`status: ACTIVE`, `domain: Architecture`). Backfill now *detects*
  these collisions (a present built-in enum field whose value is outside that
  field's enum) and surfaces them so the operator can resolve them. `--plan`
  lists every collision (`path · field: value`) and reports per-scope
  **coverage** — how many docs will catalog cleanly versus be blocked
  (collision vs. other) — so a mostly-colliding folder can't look silently
  cataloged. `--apply` skips a colliding doc whole with a rename-guidance
  message, prints an actual-coverage line (`cataloged N of M · K skipped`), and
  states projected coverage in the confirmation prompt. The resolution is the
  operator's: rename the field (`status` → `wiki_status`) and on re-run the
  value rides along as a preserved custom field while Daftari's built-in
  `status` takes its default. No auto-rename, no skip-rate threshold/abort, no
  config or schema change — detection and reporting only.

### Fixed

- **Backfill no longer launders foreign vocabulary into Daftari defaults**
  ([#116]). `daftari backfill --apply` silently overwrote a present built-in
  field whose value was outside the field's enum: `deriveProposed` preserved
  the *validator-coerced* value, and `requireEnum` returns the enum fallback for
  an out-of-enum value, so `status: ACTIVE` became `status: draft`,
  `confidence: EXPLICIT` became `low`, and `domain: Architecture` became
  `accumulation`. The fix preserves the **raw** author value (normalizing only a
  YAML `Date` to a `YYYY-MM-DD` string); the existing apply guard then skips the
  doc rather than clobbering it. This is universal across fields — a present
  malformed value of any kind is now reported, not silently coerced. A
  data-loss class sibling to [#113] (which dropped *undeclared* fields; this
  dropped the *meaning* of declared ones).

[#116]: https://github.com/mavaali/daftari/issues/116

## [1.17.1] - 2026-06-08

### Fixed

- **Frontmatter writes are now non-destructive** ([#113]). A tool-mediated write
  no longer silently drops frontmatter fields that are absent from the write
  payload. Two parts: (1) `serializeDocument` preserves any field a document
  already carries that is neither built-in nor a declared schema extension —
  undeclared custom fields now round-trip untyped instead of being stripped,
  which fixes the same loss on `vault_append` / `vault_promote` / `vault_deprecate`
  and `daftari backfill` (the path that dropped fields across 197 files in a
  single run); and (2) on the `vault_write` update path, the document's existing
  frontmatter is merged under the payload — every existing field (built-in,
  declared extension, or undeclared) is preserved, the payload wins per key, and
  an explicit `null` in the payload removes a key (opt-in deletion). The create
  path is unchanged. This makes the 1.17.0 changelog claim that existing
  frontmatter is "preserved field-by-field" actually hold. Critical-priority:
  1.17.0 shipped with this bug.

[#113]: https://github.com/mavaali/daftari/issues/113

## [1.17.0] - 2026-06-07

### Added

- **`daftari backfill` git-driven frontmatter migration** (cortex consolidation
  loop §11.1). A CLI command that adopts an existing wiki into Daftari without a
  manual migration sprint: it walks the vault, derives frontmatter defaults
  deterministically (no LLM calls) from git history and body conventions, and
  writes them per-folder on human ratification. Two-step plan/apply:
  `daftari backfill --plan [--scope <folder>]` derives proposals and stages them
  to `.daftari/backfill-plan.jsonl` (modifying no markdown), and
  `daftari backfill --apply --scope <folder> [--yes]` writes the proposals for
  one folder and commits them in a single commit (honoring the vault's
  `auto_commit` setting — with `auto_commit: false` the files are written but
  the caller owns git, matching the other write tools). `--scope` is required on
  apply so a whole-vault write can never happen by accident. Derivation: `title`
  from the first H1 (else the filename), `created`/`updated`/`updated_by` from
  git (`--diff-filter=A` first-add, last-commit, author through an optional
  `backfill.identity_map` in `.daftari/config.yaml`), `collection` from the
  parent folder, and `status: canonical` / `confidence: medium` /
  `provenance: direct` / `domain: accumulation` defaults — explicitly suggested,
  ratified by a human, never asserted. Existing frontmatter is preserved
  field-by-field; a doc whose frontmatter already validates is reported
  conformant and skipped. The plan is transient: backfill never stages or
  commits it (apply stages only the doc paths), the apply commit is the durable
  audit trail, and `.daftari/backfill-plan.jsonl` is added to the `daftari
  --init` .gitignore template (a `--plan` run also prints a reminder to gitignore
  it on wikis not scaffolded by Daftari). CLI-only for v1 — no MCP tool. See
  [docs/superpowers/specs/2026-06-06-cortex-consolidation-loop-design-direction.md](docs/superpowers/specs/2026-06-06-cortex-consolidation-loop-design-direction.md)
  §11.1.
- **Staged-action queue + `vault_ratify`** (cortex loop §11.2). A persistent
  queue of proposed vault changes awaiting human ratification — the foundation
  for the consolidation loop's "always-stage" tier. Two new MCP tools:
  `vault_stage_action` (producer; normally the curation loop, exposed for
  testing and future callers) records a proposed `promote` / `deprecate` /
  `supersede` / `merge` / `confidence-up` action with a rationale, a proposed
  diff, and a TTL (default 14 days); `vault_ratify` (consumer) lets a human
  `approve` or `reject` one pending action. On approve, it dispatches to the
  existing write path — `promote` → `vault_promote`, `deprecate` →
  `vault_deprecate` (both auto-commit). `supersede` / `merge` / `confidence-up`
  are staged only in v1 (their write tools are deferred to §11.4); approving
  one returns `applied: false` with `deferred_to: "§11.4"` and a
  `ratified-pending-tool` status. Storage mirrors the rest of Daftari: an
  append-only canonical log at `.daftari/staged-actions.jsonl` (the source of
  truth) plus a derived `staged_actions` table in the ephemeral
  `.daftari/index.db`, rebuilt from the jsonl on reindex and startup.
  `vault_lint` gains a "Staged actions" section listing pending actions
  soonest-to-expire first, and expires actions past their TTL as a housekeeping
  sweep on each invocation. See
  [docs/superpowers/specs/2026-06-06-cortex-consolidation-loop-design-direction.md](docs/superpowers/specs/2026-06-06-cortex-consolidation-loop-design-direction.md)
  §11.2.

## [1.16.0] - 2026-06-02

### Added

- **`daftari eval` cortex quality metric** (Sleep Component B). New CLI
  subcommand that scores how well an LLM can use the Daftari MCP curation
  surface to answer multi-hop questions about the vault. Three tiers
  (retrieval, cross-reference, contradiction) with a tier-weighted aggregate
  (1×/2×/3×) plus per-tier variance and trace-efficiency. The pipeline is
  seeded subgraph sampling → LLM question generation (with tier-mix top-up
  and tension-graph augmentation) → in-process answerer over the existing
  read-only tool surface → LLM grading. Runs persist incrementally, so a
  failed run is resumable with `--resume`. Generator/answerer/grader are all
  LLM-mediated via `@anthropic-ai/sdk` (new dependency, isolated to
  `src/eval/llm.ts`); the rest of the codebase stays LLM-free. Output
  artifacts live under `.daftari/eval/` (gitignored). Components A (multi-pass
  curation) and C (dependency-triggered re-curation) are deferred to
  follow-on specs. See
  [docs/superpowers/specs/2026-05-31-cortex-quality-metric-design.md](docs/superpowers/specs/2026-05-31-cortex-quality-metric-design.md).

## [1.15.0] - 2026-05-31

### Added

- **Blast radius of stale tensions** (Step 5 of the Tension Graph plan,
  cross-feature integration). `vault_lint`'s tension health surface now
  reports `blastRadiusOfStaleTensions`: the cardinality of the
  deduplicated `primary_blast` set (sources channel only — the same
  primary set `vault_tension_blast` returns) over the union of contested
  docs from every entry where `resolved: false` AND
  `agingTier === "stale"`. Renders as "Blast radius of stale tensions: N
  downstream documents". When there are no stale unresolved tensions the
  metric is 0; the line always renders for consistency with the rest of
  the tension health section. Reuses `computeBlast` from
  `tension-blast.ts` — advisory link edges still participate in BFS
  traversal, but the published metric stays disciplined to the primary
  channel.

- **Tension blast radius** (Phase 3 of the Tension Graph plan). New
  `vault_tension_blast` tool computes the transitive closure of
  downstream documents that cite or link a contested document — or the
  union over a contested cluster. Accepts exactly one of `document` or
  `cluster_id`. Two confidence channels: `primary_blast` (via `sources`
  frontmatter) is authoritative; `advisory_blast` (via in-vault markdown
  links) is suggestive. `superseded_by` is not a blast edge — the doc
  that supersedes a contested doc is the replacement, not an inheritor.

- **Tension clusters** (Phase 2 of the Tension Graph plan). New
  `vault_tension_clusters` tool computes connected components of the
  tension graph over unresolved, non-accepted tensions. Cluster IDs are
  content-addressed (`cluster:` + first 8 hex chars of sha256 of
  canonical-sorted member paths) — stable across runs for unchanged
  membership; a different ID encodes a different membership. `vault_lint`
  reports cluster count, max size, and flags clusters that are large
  (>5 docs, smell) or aged (oldest tension >90 days, tech debt).

- **Tension aging tiers** (Phase 4 of the Tension Graph plan). Tensions
  in the tension log now report aging tiers (Fresh 0–30d / Aging 31–90d
  / Stale 90+d) in `vault_lint`, with kind-specific lint copy at the
  stale tier. Unspecified tensions and tensions resolved with kind
  `accepted` are excluded from the aging pipeline — the former because
  they predate classification, the latter because explicitly accepted
  persistent disagreements are stable epistemic features rather than
  debt.

## [1.14.0] - 2026-05-31

### Added

- **Multi-vault MCP router** (`packages/router/`, published as
  `daftari-router` v0.1.0). One MCP connection that spans N daftari
  vaults: read/write tools dispatch to the named vault; search, status,
  lint, themes, index, and reindex fan out across every child and merge
  results. Vault selection via explicit `vault:` arg or vault-prefixed
  paths (e.g. `devops:runbooks/k8s.md`). Catalog seeded from the first
  child; heterogeneous tool surfaces are warned to stderr. Phase 1 — no
  HTTP transport, no auth, no cross-vault lint, no score normalization
  across heterogeneous embedding models. See
  [docs/multi-vault-howto.md](docs/multi-vault-howto.md) for the
  task-oriented walkthrough and
  [packages/router/README.md](packages/router/README.md) for the
  reference.

- **Tension taxonomy and resolution** (Phase 1 of the Tension Graph plan).
  Tensions now carry a `kind` (temporal | factual | interpretive |
  unspecified). New tool `vault_tension_resolve` records how a tension was
  closed (superseded | corrected | accepted | invalid) with optional
  rationale and references. `vault_lint` reports tension counts by kind
  and resolution kind, and surfaces a separate "stable acknowledged"
  count for explicitly accepted persistent disagreements. Legacy entries
  without a `kind` field read as `unspecified` and produce no warnings.

### Changed

- **`vault_reindex` coalesces with an in-flight indexing pass** instead
  of returning a busy error. When a reindex is already running (e.g. the
  startup-time background pass kicked off when daftari boots a fresh
  vault), `vault_reindex` now awaits it and then runs the caller's
  requested reindex against a hot cache. Previously, an agent that
  asked for a reindex during that startup window got a "still indexing"
  refusal — a footgun the router stress-tested into a real test failure.

### Fixed

- Test helper `temp-vault.ts` `cpSync` filter now skips `.git/` as well
  as `.daftari/`. The sample-vault fixture is itself a real git repo;
  without this, the fixture's `.git` was being copied into every temp
  vault, making `isGitRepo(vault)` return true for what was supposed to
  be a fresh directory. Three pre-existing test-helper failures in
  `test/utils/git.test.ts` and `test/tools/write.test.ts` are fixed in
  passing.

## [1.13.1] - 2026-05-30

### Changed

- Expanded README `Coherence audit` section: multi-repo case promoted to the
  headline, sample output added, transitive staleness defined in plain
  language, GitHub Actions CI snippet added, exit-code table added, CLI flags
  documented separately from `audit.yaml`. No code changes — docs only.

## [1.13.0] - 2026-05-30

### Added

- `daftari audit` CLI subcommand. Scans N markdown repos and reports broken
  cross-repo references and link-graph transitive staleness. Outputs markdown
  (default: stdout) and optional JSON. Exit code 1 if `fail_on.broken_refs` or
  `fail_on.transitive_staleness` thresholds are exceeded. Anonymous repos passed
  via `--repo` get no URL patterns — URL-based cross-refs into them aren't
  detected; use `--config` with an `urls:` block to enable them. See issue #85.

## [1.12.6] - 2026-05-27

### Changed

- **`manifest.json` `description` and `long_description` rewritten to
  lead with the cortex framing.** Brings the `.mcpb` install UI (which
  Claude Desktop shows when a user installs the extension) into sync
  with the Anthropic Connectors Directory listing copy. Previously,
  the listing leads with "an external cortex for AI agents…" while the
  install UI led with "an MCP server that exposes a curated markdown
  vault" — same facts, different framing. Same product describing
  itself two ways was a coherence cost worth paying down.

  - `description` is now the tagline ("A persistent cortex Claude
    reads, writes, and curates over time.") instead of the older
    knowledge-vault opener.
  - `long_description` is the 47-word cortex-led version used in the
    directory listing form (which caps at 50 words). Trims the
    `OPENAI_API_KEY` env-var hint and the `embeddings.provider:
    openai-3-small` config path from the long copy — both still live
    in `PRIVACY.md` and the README for anyone wiring up the OpenAI
    embedding provider.

  No functional change. The `.mcpb` artifact is repacked from this
  commit so the bundled manifest matches what's submitted to the
  directory.

## [1.12.5] - 2026-05-26

### Changed

- **Submission-ready prep for the Anthropic Connectors Directory.** Three
  changes bundled into one release in preparation for desktop-extension
  submission:

  - **Privacy Policy section added to `README.md`.** The Anthropic
    submission policy requires the privacy notice to appear in three
    places: the standalone policy file (`PRIVACY.md`, already present),
    the `manifest.json` `privacy_policies` array (already present), and a
    section in `README.md` (missing until now). The README section
    links to `PRIVACY.md` for the full text.

  - **Frontmatter enum constraints exposed in MCP input schemas (#74).**
    `vault_write`'s `frontmatter` argument was previously typed as a
    generic `object` with a prose description listing required field
    names but not allowed values. Agents discovered the `domain` /
    `status` / `confidence` / `provenance` enum constraints only by
    submitting an invalid value and parsing the rejection message, then
    retrying. The input schema now declares each field as a typed
    property with the proper `enum` constraint sourced from the
    canonical TypeScript constants in `src/frontmatter/types.ts` —
    single source of truth, no drift. MCP clients that introspect tool
    schemas (Claude Desktop does) surface the valid values to the model
    up front, killing the rejection-and-retry round trip.

  - **Tool description audit for prompt-injection patterns.** Read all
    14 tool descriptions against Anthropic's review criteria. None
    instruct Claude to call unrequested software, interfere with other
    tool invocations, pull behavioral instructions externally, contain
    hidden directives, or override system instructions. No changes
    required — sweep documented here for the record.

## [1.12.4] - 2026-05-26

### Fixed

- **MCPB now runs inside Claude Desktop's Electron runtime.** The
  v1.12.0–v1.12.3 `.mcpb`s shipped only **Node** prebuilds of
  `better-sqlite3` (ABI v127 for Node 22, ABI v137 for Node 24). Claude
  Desktop is an Electron app and spawns MCP servers inside its bundled
  Electron Node runtime, where `process.versions.modules` reflects the
  **Electron** ABI (e.g. 145 for Electron 42), not the standalone Node
  ABI. The loader couldn't find a matching binary, and `vault_write`
  / any other call into the SQLite layer failed at first use with
  "Release-win32-x64-145 not found".

  `scripts/pack-mcpb.mjs` now fetches Electron prebuilds in addition to
  Node prebuilds: v140 (Electron 39), v143 (Electron 41), v145
  (Electron 42), each for both `darwin-arm64` and `win32-x64`. Combined
  with the existing Node v127 / v137 binaries, the artifact now ships
  10 `better-sqlite3` binaries covering Node 22, Node 24, and the
  current ~3 Electron majors that Claude Desktop releases plausibly
  target. Sharp and onnxruntime-node are NAPI-based (ABI-stable across
  Node + Electron) so they don't need this treatment; sqlite-vec is a
  loadable SQLite extension, not a Node addon, so it doesn't either.

  Adding support for a future Electron version is now a one-line
  TARGETS table entry — the script fetches the right tarball straight
  from the `better-sqlite3` GitHub release.

## [1.12.3] - 2026-05-26

### Fixed

- **Slimmer MCPB — drops devDependencies from the artifact.**
  Previously, `mcpb pack` packed whatever was in `node_modules`,
  including ~75 MB of devDependencies (typescript, vitest, vite, tsx,
  biome, etc.) and their thousands of transitives. The bloat had two
  real consequences:
  - On Windows, Claude Desktop's extension-upgrade flow recursively
    deletes the prior install. Large file counts hit
    `ENOTEMPTY: directory not empty, rmdir …` races in the rmdir step
    (failure mode reproduced against `picocolors`, a transitive of
    several dev tools), leaving the install half-complete.
  - Pointless download size for every install/upgrade.

  `scripts/pack-mcpb.mjs` now runs `npm prune --omit=dev` after
  `npm run build` and before extracting the win32-specific tarballs.
  The build's TypeScript compilation still has its devDeps available;
  the runtime artifact does not. PR #66 had flagged this as
  out-of-scope at the time.

## [1.12.2] - 2026-05-26

### Fixed

- **MCPB now bundles `sqlite-vec-windows-x64`.** The v1.12.1 `.mcpb`
  shipped fine on macOS but failed on Windows during scaffold /
  reindex with `Cannot find package 'sqlite-vec-windows-x64'`. Same
  root cause as the v1.10.0 sharp / better-sqlite3 problem: `sqlite-vec`
  publishes per-platform binaries as `optionalDependencies`, so a
  darwin-arm64 pack host only installs `sqlite-vec-darwin-arm64`.
  `scripts/pack-mcpb.mjs` now also fetches the
  `sqlite-vec-windows-x64@0.1.9` tarball and extracts `vec0.dll` into
  `node_modules/sqlite-vec-windows-x64/`. No loader patch needed —
  sqlite-vec's own loader resolves the right subpackage via
  `import.meta.resolve()` based on `process.platform` /
  `process.arch`. SQLite extensions are not NAPI / not ABI-bound, so
  one binary per platform covers all Node versions.

## [1.12.1] - 2026-05-26

### Fixed

- **MCPB now runs on Node 24 hosts.** The v1.12.0 `.mcpb` only shipped
  `better-sqlite3` binaries built against Node 22 (ABI v127); on a Node
  24 host (ABI v137) the loader failed with `NODE_MODULE_VERSION`
  mismatch and the server never booted. `scripts/pack-mcpb.mjs` now
  fetches both ABIs for both platforms (4 binaries total: darwin-arm64
  × {v127, v137} + win32-x64 × {v127, v137}) and stages each under
  `build/Release-${platform}-${arch}-${modules}/`. The loader patch in
  `better-sqlite3`'s `lib/database.js` now includes
  `process.versions.modules` in the path, so the right binary is
  selected at runtime for the host's Node version. Sharp and
  onnxruntime-node are NAPI-based (ABI-stable across Node versions)
  and don't need this treatment.

## [1.12.0] - 2026-05-26

### Added

- **Cross-platform MCPB packaging (#66).** The `.mcpb` artifact now
  boots on both macOS (arm64) and Windows (x64). A single universal
  package bundles platform-tagged native binaries for `better-sqlite3`
  (under `build/Release-${platform}-${arch}/`) and `sharp`, and a
  one-line loader patch in `better-sqlite3`'s `lib/database.js`
  selects the right binary at runtime from `process.platform` /
  `process.arch`. The manifest's `compatibility.platforms` is back
  to `["darwin", "win32"]`. `npm run pack:mcpb` (new) builds the
  universal artifact from a darwin-arm64 host.

- **MCP tool annotations.** All 14 tools now carry a `title` and the
  appropriate safety hint — `readOnlyHint` for read/search/analysis
  tools, `destructiveHint` for write and curation tools. MCP clients
  use these to label tools and to decide when to prompt for
  confirmation before a call.

### Fixed

- **`vault_write` no longer rejects writes that omit `updated` /
  `updated_by`.** The server stamps both fields on every write, so requiring
  callers to also supply them was redundant — and a caller who omitted them
  (reasonably) got `invalid frontmatter: updated: missing required field;
  updated_by: missing required field`. The fields are now filled in before
  built-in schema validation runs, then re-stamped post-validation by
  `performWrite` as before. Callers that still supply them keep working — the
  server-side stamp wins, identical to the previous behavior. The MCP input
  schema description now flags both fields as server-managed.

## [1.11.0] - 2026-05-21

### Added

- **`vault_themes` thematic clustering** (#56). New MCP tool surfaces
  thematic clusters across the vault. For each document the tool mean-pools
  its chunk embeddings into one vector, L2-normalises, and clusters the
  resulting per-document set with hand-rolled k-means (k-means++ init,
  Lloyd's iterations). Default behaviour sweeps k ∈ {10, 15, 20, 25} and
  picks the k with the best mean silhouette; an explicit `k` argument
  skips the sweep. Each theme returns a heuristic label (TF-IDF over
  titles + tags — no LLM call), a coherence score (mean pairwise cosine
  inside the cluster — `null` for singleton clusters, where there are no
  pairs to average), representative documents nearest the centroid, the
  most frequent tags, and `secondaryDocs`: documents whose primary
  cluster is elsewhere but whose pooled vector also aligns with this
  theme's centroid (surfaces cross-cutting documents that the hard
  one-doc-one-theme partition would otherwise hide). Optional
  `collection` and `tags` filters scope clustering; RBAC drops documents
  the caller cannot read. Output is deterministic for the same vault
  (fixed seed). No new storage — reads the existing `chunks` /
  `embeddings` tables. v1 is one-doc-one-theme at the partition level
  (`documentCount` still partitions by primary); true multi-theme
  membership, HDBSCAN, seeded-search/coverage mode, and LLM labels are
  deferred.

## [1.10.0] - 2026-05-21

### Added

- **Per-vault process lockfile** (#52). Daftari now acquires
  `.daftari/process.lock` on startup and refuses to share a vault with
  another live daftari process. If a live instance is already holding the
  vault, the new instance sends SIGTERM to the holder, waits up to 3
  seconds for it to exit, then takes over. Stale lockfiles (dead PID, or
  PID recycled to an unrelated process) are overwritten silently. This is
  defense-in-depth against MCP clients that leak server subprocesses on
  timeout/reconnect — the reported symptom was 112 daftari processes
  accumulating against one vault. With the lock, at most one process
  holds the vault at any time.

  **Known limitation:** the takeover interrupts in-flight reindex. On
  first run against a large vault, if the MCP client is in a tight
  retry/respawn loop, the index may be repeatedly aborted before it
  completes. Workaround: run `daftari --vault <path> --reindex` once
  manually from the shell. Resumable reindex is tracked as a follow-up.

## [1.9.1] - 2026-05-21

### Fixed

- **sqlite-vec load error triage** (#46). Extension-load failures now
  surface one of three actionable messages depending on the failure mode:
  MODULE_NOT_FOUND (re-run `npm install` without `--omit=optional`),
  extension loading disabled (rebuild better-sqlite3 from source), or ABI /
  OS error (platform compatibility hint with the OS reason verbatim).

- **sqlite-vec ABI smoke-test** (#48). After `sqliteVec.load()` returns,
  `openIndexDb` now runs a 1-vector KNN roundtrip against a temp virtual
  table. A silent ABI mismatch — where the shared library dlopen'd but the
  SQLite virtual-table machinery is broken — is caught at startup and
  surfaces a `smoke-test` / `ABI mismatch` error instead of corrupting
  vectors at query time.

- **Required `expectedVecDim` in `openIndexDb`** (#47). The optional
  `expectedVecDim` parameter with a silent `?? 384` fallback has been made
  required. Callers that omit the dimension now get a compile-time error
  instead of silently creating a wrong-dimension embeddings_vec table.

- **Embedding dim-mismatch counter in `vault_status`** (#49). `vault_status`
  now includes `embeddingDimMismatches`, a count of rows in the embeddings
  cache whose recorded `dim` does not match the current provider's dimension.
  Non-zero values indicate stale cache rows from a previous provider that
  will be re-embedded on the next reindex.

- **Watcher drain after reindex** (#50). The fs.watch event handler no
  longer busy-polls during a full reindex. Events that arrive while
  `vault_reindex` is running are collected in a deferred map and dispatched
  in a single batch via `onceIndexReady()` after the reindex settles — zero
  extra timer firings per event during a long reindex.

## [1.9.0] - 2026-05-21

### Added

- **fs.watch reactive indexing** (#38, PR 3 of 5). The server now keeps the
  search index in sync with the markdown files at write time, not just at
  startup. A chokidar watcher runs over the vault root after the MCP
  transport is up and the cold-start reindex (if any) has finished;
  `add` / `change` events trigger an `indexDocument()` pass for the
  affected file, and `unlink` evicts the document and patches the
  freshness manifest so the next startup does not see a missing file as
  drift. Events are debounced per-path with a 500ms window — an
  editor's atomic-rename save burst coalesces into one indexer call —
  and `unlink` events re-stat before deleting, so FSEvents / iCloud /
  Dropbox phantom unlink+add pairs during atomic-rename saves are
  treated as a change instead of a delete. Daftari's own writes are
  suppressed from the watcher path: the write-path tools register the
  absolute path after their in-process `indexDocument()` returns, and
  the watcher silently drops the chokidar event that follows. The new
  `watch` config flag (default `true`) lets read-only or scripted
  environments disable the watcher entirely. The startup freshness
  check (manifest mtimes vs disk, see #36) remains as the reconciliation
  backstop for events the watcher drops.

- **Pluggable embedding backend** (#38, PR 4 of 5). The embedding model is
  no longer hard-coded; a new `EmbeddingProvider` interface lets the vault
  owner choose between two backends in `.daftari/config.yaml`:

  ```yaml
  embeddings:
    provider: local-minilm   # default. Other values: openai-3-small.
  ```

  - **`local-minilm`** (default, 384-dim) is the existing
    `all-MiniLM-L6-v2` path run via `@huggingface/transformers` — free,
    fully local, slow on cold-start.
  - **`openai-3-small`** (1536-dim) calls OpenAI's `text-embedding-3-small`
    endpoint. ~10x faster on large vaults but paid. Requires
    `OPENAI_API_KEY` in the server's environment; a missing key is a hard
    config error at startup, not a silent fallback. Batches at 96 inputs
    per request with exponential backoff on 429 / 5xx (up to 3 retries).

  The `embeddings` table gains a `dim` column (schema bump 3 → 4) as
  defense-in-depth against a corrupt or cross-provider mix. The schema
  bump rebuilds the index cleanly — derived from the markdown files, no
  manual migration needed. Switching providers between server runs is
  safe: the `(content_hash, model)` composite PK lets both providers'
  rows coexist, and the new provider's first reindex naturally populates
  its own row set without re-embedding under the old id.

### Changed

- **SQL-native search via FTS5 and sqlite-vec** (#38, PR 5 of 5 — closes
  the #38 unbundle). The hand-rolled BM25 ranker (a JavaScript scan over
  a JSON tokens column) and the brute-force JavaScript cosine loop are
  both gone; lexical search now runs through an FTS5 virtual table
  (`documents_fts`) and vector search through a sqlite-vec `vec0`
  virtual table (`embeddings_vec`). Both halves are one prepared
  statement; SQLite's built-in BM25 ranks FTS5 matches, sqlite-vec's
  cosine KNN ranks vector matches. AFTER INSERT / UPDATE / DELETE
  triggers on the `documents` table keep the FTS5 mirror in sync — the
  indexer never writes to the virtual table directly. Schema bumped
  4 → 5; the index is a derived cache so the bump triggers a clean
  rebuild from the markdown files. The vec table is sized at the active
  embedding provider's dim and rebuilt on provider switch (the durable
  `embeddings` cache is per-`(content_hash, model)` and survives the
  vec-table rebuild, so a switch back to the previous provider is all
  cache hits). New dependency: `sqlite-vec`. New prerequisite:
  `better-sqlite3` with extension loading enabled — the npm prebuilt
  has it on by default, so `npm install` is the only setup step in the
  common case; a custom build with it disabled is a hard startup error
  with actionable text (`npm rebuild better-sqlite3 --build-from-source`).
  This is the final follow-up in the #38 unbundle; v1.9.0 ships as a
  grouped release covering all five.

- **Lazy embedding model load with background warm-up** (#38, PR 2 of 5).
  The MiniLM embedding model no longer loads at server startup. With the
  v1.8.0 content-addressed cache, a startup whose freshness manifest matches
  disk skips the reindex pass, and a reindex whose chunk hashes are all
  cached skips `embed()` entirely — so the model load (~100MB, ~500ms cold)
  is now deferred until something actually needs to embed. A read-only role
  that only calls `vault_read` / `vault_search` against a fully-cached
  index never loads the model at all. After the MCP transport opens and the
  freshness check / background reindex begins, the server kicks off a
  `warmModel()` in a `void` background promise so the first user search
  does not pay the cold-start cost. A warm-up failure (no network on the
  first run, model download blocked) is logged to stderr but never crashes
  the server — the next `embed()` call retries. The warm-up is gated by a
  new optional `warm_embeddings` flag in `.daftari/config.yaml` (default
  `true`); set it to `false` for read-only deployments or memory-constrained
  environments. The transport-open-before-indexing ordering from v1.7.1
  is preserved — no startup hang regression. A new `modelStatus` field on
  the in-process `IndexState` (`cold` / `warming` / `ready` / `error`) lets
  tools surface "embeddings warming" context when a client retries against
  a warming model rather than misreporting an indexing pass.

## [1.8.0] - 2026-05-20

### Changed

- **Content-addressed embedding cache** (#38, PR #39). Embeddings are no
  longer keyed by `(path, chunk_index)` — they now live in a separate
  `embeddings` table keyed by `(content_hash, model)`, where
  `content_hash` is the SHA-256 of the chunk's text. `chunks` rows carry
  a `content_hash` column and join to `embeddings` for the current model.
  A reindex now hashes every chunk, asks the cache which hashes already
  have a row, and only embeds the misses — so the cost of a reindex
  scales with the number of *changed chunks*, not the size of the vault.
  An edit to one paragraph re-embeds one chunk; a rename re-embeds zero;
  a paragraph moved verbatim to another file re-embeds zero. The
  composite primary key on `(content_hash, model)` is intentional: a
  future model migration can keep both the old and new model's
  embeddings present under the same hash. After writing chunks, the
  reindex runs an internal `vault_gc` step that drops embeddings rows
  whose `content_hash` is no longer referenced by any chunk, so the
  cache does not accumulate orphans. `index.db` rebuilds cleanly on the
  schema bump (the index is a derived cache); the first reindex after
  upgrade is a one-time full embed that populates the cache, and every
  reindex after that is incremental. This is PR 1 of the #38 unbundle;
  fs.watch reactive indexing, lazy model load, FTS5, sqlite-vec, and
  pluggable embedding backends are tracked as separate follow-ups.

## [1.7.1] - 2026-05-19

### Fixed

- **MCP server hang at startup** (#35, PR #36). The server no longer re-embeds
  the entire vault on every launch and no longer waits for indexing to finish
  before opening the stdio transport. Three compounding bugs are fixed:
  (1) `main()` always called `reindexVault` even when `.daftari/index.db`
  already reflected the files on disk — every restart re-embedded the whole
  vault (~25 minutes on a 3,500-file vault); now a path→mtime manifest is
  persisted in the SQLite meta table and compared on startup, so an
  unchanged vault skips the embedding pass entirely. (2) The
  `StdioServerTransport` opened only after indexing completed, so MCP
  clients could not answer `initialize` for the whole duration; the
  transport now opens first and indexing — when required — runs as a
  background task. (3) Progress was emitted only on TTY stderr, leaving
  every real (non-TTY) MCP client with zero output during a cold start;
  progress now streams on stderr in both TTY (\\r-updated) and pipe (full
  line every ~5%) modes. A new in-process `IndexState`
  (`ready`/`indexing`/`error` + progress) gates `vault_search`,
  `vault_search_related`, `vault_reindex`, `vault_write`, `vault_append`,
  `vault_promote`, and `vault_deprecate` while indexing — those tools
  return a progress-bearing busy error so clients can retry. Read tools
  (`vault_read`, `vault_index`, `vault_status`) are unaffected because
  they go to the filesystem, not the index. `--reindex` remains the one
  synchronous mode (rebuild, exit).

## [1.7.0] - 2026-05-19

### Added

- **Pre-write transform hooks** (#32). New `pre_write_transform` hook phase
  runs before `validateFrontmatter` and can derive or override frontmatter
  fields. Returns `Partial<Frontmatter>`. Refuses via throw. Existing
  `pre_write` validators continue to run unchanged after validation. Closes
  the gap where v1.6.0 hooks could observe and reject but could not derive
  built-in fields. Declared under `hooks.pre_write_transform` in
  `.daftari/config.yaml`; the runner merges each hook's patch Object.assign
  style — shallow, last-writer-wins. Phase order is rigid:
  `pre_write_transform` (declaration order), then `validateFrontmatter`, then
  `pre_write` (declaration order), regardless of config layout. Fires for
  `vault_write` and `vault_append`; `vault_promote` and `vault_deprecate`
  bypass it, matching the `pre_write` bypass.

### Changed

- The existing `pre_write` hook surface continues to half-mutate: a mutation
  to `rawFrontmatter` inside a `pre_write` hook propagates for extension
  fields but not for built-in fields. This behavior is preserved for
  backward compatibility but is now implementation detail — new mutations
  should use `pre_write_transform`.

## [1.6.0] - 2026-05-19

### Added

- **Pre-write validation hooks** (#29, PR #30). Vault owners can register ES
  module hooks in `.daftari/config.yaml` under `hooks.pre_write`. Each hook
  exports a default function `(frontmatter, context) => ValidationIssue[]` and
  runs before the write completes; any returned issue blocks the write,
  matching the existing built-in schema-validation contract. Hooks fire for
  `vault_write` (create + update) and `vault_append`; `vault_promote` and
  `vault_deprecate` intentionally bypass them — those are narrow,
  server-controlled metadata mutations, not user-authored content. Run-all
  ordering: every declared hook runs even if an earlier one returned issues,
  and the caller gets one consolidated issue list. Loud failure mode: a hook
  throw becomes a synthetic blocking issue tagged with the hook path; a
  non-array return or a malformed issue object is also a synthetic blocking
  issue. Hooks load via ESM dynamic import with vault-root-relative paths
  only — absolute paths and `..` escapes are rejected. Unrecognised keys
  under `hooks:` are loud config errors so future surfaces (`pre_read`,
  `post_write`) can't be silently shadowed by typos. Validate-only in v1;
  mutation is a deliberate follow-up. Trust model documented in the README:
  hooks run in-process with full host capability, so vault owner is
  responsible for the contents of `.daftari/hooks/`.

### Changed

- **Hook loader busts the ESM module cache on each call** so hot-edits to a
  hook file are picked up on the next write without a server restart. The
  loader appends a `?t=<mtimeMs>` suffix to the import URL; the suffix
  changes only when the file changes, so unchanged hooks still hit the
  cache.

## [1.5.1] - 2026-05-18

### Fixed

- **Reindex no longer exhausts memory on mid-sized vaults** (#25). `reindexVault`
  embedded every chunk across the whole vault in a single model call, which
  padded the batch to its longest sequence and allocated activation tensors
  proportional to the total chunk count — so peak memory scaled with vault
  size. Past ~200 documents the allocation exceeded RAM and the process
  stalled in a GC/swap death spiral with no output. Embedding now runs in
  fixed-size sub-batches, keeping peak memory flat regardless of vault size
  (a 600-chunk embed dropped from ~3.5 GB to ~325 MB peak RSS).
- **Reindex reports progress instead of running silent.** On an interactive
  terminal, `--reindex` now prints a single-line `embedding N/M chunks`
  counter, so a large-vault reindex can be distinguished from a hang.

## [1.5.0] - 2026-05-18

### Added

- **`auto_commit` opt-out for the write path** (#22). A vault can set
  `auto_commit: false` in `.daftari/config.yaml` to suppress the auto-commit
  step on `vault_write` / `vault_append` / `vault_promote` / `vault_deprecate`.
  The file is still written, indexed, and provenance-logged; only the git
  commit is skipped, so the caller owns staging and committing. This lets a
  vault nested inside a larger repo defer to that repo's branching and PR
  workflow. `WriteResult` now reports `committed` (boolean) and `commit` is
  `null` when no commit was made. Backward compatible — `auto_commit` defaults
  to `true`, the behavior shipped today.

### Fixed

- The scaffolded `.gitignore` now excludes `.daftari/curation-log.jsonl`. The
  provenance log was always documented as local, git-ignored audit state but
  was never actually listed in the ignore file. This matters most for
  `auto_commit: false` vaults nested in a larger repo, where the unignored log
  would otherwise churn the host repo's `git status` on every write.

## [1.4.0] - 2026-05-18

### Added

- **Config-driven schema extensions for domain-specific frontmatter** (#19).
  Vaults can declare typed extension fields in a `schema_extensions` block of
  `.daftari/config.yaml` — `string` (with an optional regex `pattern`), `date`,
  `number`, `boolean`, `array<string>`, and `enum`, each optionally `required`
  or carrying a `default`. Extensions participate in `vault_write` validation
  and serialize after the built-in fields in stable config declaration order.
  Malformed extension declarations fail config load loudly, matching the RBAC
  config contract. Backward compatible — vaults with no `schema_extensions`
  block behave exactly as before. See
  [docs/schema-extensions.md](docs/schema-extensions.md).

## [1.3.0] - 2026-05-18

### Added

- **Optimistic concurrency for the write path** — `vault_read` now returns a
  `version` token (the SHA-256 of the file as read), and the write tools
  (`vault_write`, `vault_append`, `vault_promote`, `vault_deprecate`) accept an
  optional `base_version`. When supplied, the server re-hashes the file inside
  the write lock and rejects the write with a `stale write:` error if it no
  longer matches — closing the stale-write gap the file lock could not catch.
  Rejected stale writes are recorded in the provenance log with a
  `rejected_stale` action. Omitting `base_version` preserves last-write-wins
  behavior, so the change is fully backward compatible. (#14)

## [1.2.0] - 2026-05-17

### Added

- **Structured epistemic-surface fields** — `questions_answered` and
  `questions_raised` are now optional frontmatter array fields, making the
  Questions Answered / Questions Raised convention tool-queryable. `vault_index`
  gains a `has_unanswered` filter and returns each document's questions;
  `vault_lint` gains a sixth check, `unansweredQuestions`, that flags a question
  raised in one document but answered in none. Additive and optional — vaults
  and callers without the fields are unaffected, and the `--init` scaffold now
  seeds the fields in its example documents. (#15)
- **`docs/worked-example.md`** — a three-write walkthrough showing compilation
  over retrieval: one document maturing from draft to canonical, contrasted
  with RAG. (#13)
- **`docs/curation-workflow.md`** — the reference curation loop: how an agent
  should act on `vault_lint` output instead of letting it accumulate. (#17)
- **README "Search internals" section** — documents the hybrid-search embedding
  model (`all-MiniLM-L6-v2`, 384-dim, run locally with no embedding API and no
  API key) and the BM25-only fallback. (#11)
- **README etymology line** — "Daftari" glossed from دفتر. (#12)

### Changed

- **Layer 3 reframed from "write arbitration" to "write safety"** — the README
  and architecture doc now describe what is shipped (single-writer-per-file
  safety) rather than implying multi-agent write coordination. Adds a "Known
  limitations" subsection and points at optimistic concurrency (#14) as the v2
  direction. (#16)

## [1.1.1] - 2026-05-17

### Fixed

- **CLI silently no-opped when invoked via a symlink** — `npx daftari`,
  `npm i -g daftari`, and any `node_modules/.bin/daftari` shim launch the CLI
  through a symlinked launcher. The entry-point guard compared `import.meta.url`
  against `process.argv[1]` without resolving symlinks, so the check never
  matched and the installed `daftari` command exited 0 having done nothing —
  the `npx daftari --init` Quickstart included. Both sides are now resolved
  with `realpathSync` before comparing.

## [1.1.0] - 2026-05-17

### Added

- **Inline decay surfacing** — `vault_read` and `vault_search` responses now
  carry a `decay` assessment, so an agent cannot silently trust knowledge that
  has decayed. A new `computeDecay` derives a per-document decay state —
  `deprecated`, `warn`, or `aging` — from frontmatter; a warning banner is
  rendered for `warn` and `deprecated` documents and withheld for healthy or
  merely `aging` ones (the scarcity rule). The banner is never written into a
  document's body. The search index gained `ttl_days`, `created`, and
  `superseded_by` columns, with schema versioning to rebuild on a schema change.

## [1.0.0] - 2026-05-17

First public release. Daftari is an MCP server that exposes a curated markdown
vault to AI agents, exposing 13 tools over stdio.

### Added

- **Read path** — `vault_read`, `vault_index`, and `vault_status` for reading
  documents, listing them by collection/status/domain/tags, and reporting vault
  health (file counts, invalid frontmatter, staleness distribution, unresolved
  tensions, recent writes).
- **Hybrid search** — `vault_search`, `vault_search_related`, and
  `vault_reindex`. BM25 lexical ranking fused with vector semantic similarity,
  with tunable weights and graceful fallback to lexical-only when embeddings are
  unavailable.
- **Write path** — `vault_write`, `vault_append`, `vault_promote`, and
  `vault_deprecate`. File-level write locks (SQLite-backed, 60-second TTL),
  every write auto-committed to git, and a provenance log of who wrote what.
- **Curation engine** — `vault_lint`, `vault_tension_log`, and
  `vault_provenance`. Advisory TTL-based staleness detection, contradiction
  (tension) logging, lint checks, and per-document write history. Reports
  problems; does not auto-fix.
- **Config-driven RBAC** — roles and per-collection read/write/promote
  permissions declared in `.daftari/config.yaml`; enforced across every tool.
  Unknown or absent roles fall back to a deny-all guest.
- **CLI** — `daftari --init` scaffolds a new vault (collections, RBAC config,
  example documents, git history, search index); `daftari --vault` serves it.
- 160 tests covering all 13 tools and their supporting modules.

[1.32.0]: https://github.com/mavaali/daftari/releases/tag/v1.32.0
[1.31.0]: https://github.com/mavaali/daftari/releases/tag/v1.31.0
[1.5.1]: https://github.com/mavaali/daftari/releases/tag/v1.5.1
[1.4.0]: https://github.com/mavaali/daftari/releases/tag/v1.4.0
[1.1.1]: https://github.com/mavaali/daftari/releases/tag/v1.1.1
[1.1.0]: https://github.com/mavaali/daftari/releases/tag/v1.1.0
[1.0.0]: https://github.com/mavaali/daftari/releases/tag/v1.0.0
