# Daftari for Obsidian Desktop

Check a policy before making a promise. Search the team vault, open a source, see the company's decision and its dissenters, then contribute an attributed position. Your Obsidian vault stays local. Daftari serves the company copy.

## Install the plugin

1. Use Obsidian Desktop 1.12 or later. Download the [Daftari 0.1.1 ZIP](https://github.com/mavaali/daftari/releases/download/v3.21.0/daftari-obsidian-0.1.1.zip) or build from a Daftari checkout with the repository's development dependencies installed.

   ```sh
   node integrations/obsidian/build.mjs
   ```

2. Copy the **`daftari` folder** from `integrations/obsidian/dist/` into your chosen vault's `.obsidian/plugins/` folder. If given a ZIP, extract it there. The final paths are `.obsidian/plugins/daftari/main.js`, `manifest.json` and `styles.css` in the same directory.
3. Reload Obsidian, enable **Daftari** under **Settings → Community plugins**, then run **Daftari: Open team vault** or click the library icon.
4. Enter your team's final HTTPS endpoint, such as `https://knowledge.example.com/mcp`, and your individual bearer token. Paste just the token or choose a named Obsidian secret. Click **Connect**.

This is a manually installed desktop build. It uses Node's HTTP transport. There is no mobile client, browser login flow or background note sync.

## Try the multi-user demo

From the repository root with its development dependencies installed, run

```sh
node_modules/.bin/tsx integrations/obsidian/demo.mts
```

The command creates a temporary vault on loopback and prints its endpoint and three temporary tokens. It takes no vault path or company credential. Leave the command running while trying these roles. Disconnect between accounts.

- **Sam** can read. Search for `Atlas`, open **Atlas returns**, compare the 30-day policy with Li's current 14-day objection, then open the expired terms.
- **Dev** can propose. Add a qualification and preview it. Submit and look for the pending proposal ID. Sam still sees the original document.
- **Li** can contribute directly. Review the terms, go back and cite `policy/terms.md`. The preview names the revision it will recheck. A new position replaces Li's live position. The dissent recorded at ratification stays intact.

Press Enter in the terminal to shut down and remove the temporary vault. The demo disables Git commits, so a live contribution reports no commit. The server comes from your checkout. Daftari 3.17 shows expiry on the terms page and 3.20 also warns on the citing page.

## Review a claim

- Search for a term such as `Atlas`. Open a result before relying on it. The list shows the server's search warnings. Opening a document refreshes its row with additional evidence, including objections that have no matching tension record.
- Check **Applies**, **Age check**, **Confidence** and the sources independently. Recent activity can include a comment or qualification. An expired policy can still be marked canonical.
- A matching run input shows the revision the writer read when the server recorded it. `pending-broken` can reflect an edit before or after save. `pending-unchecked` means the server cannot establish enough about the input. Review it in a fresh run. Older servers can only confirm what changed after save. A run may also include background reading.
- A company can ratify one position and keep the minority view. The banner can show a current counterposition. **Dissent at ratification** preserves what the decision maker saw. **Current positions** includes later statements.
- Open a cited vault path to inspect its contents, then use **Back**. Eligible paths include `policy/terms.md` and `vault:policy/terms`. Text, HTML, embeds and external references stay inert. Visible successor links come from the search result. Amendments and citation warnings depend on server support.
- **Add position** offers **Support**, **Dispute** or **Qualify**. Choose confidence and evidence basis separately. Enter a statement, an optional effective date for your position, and one reference per line. Review the audience and references in **Preview**. **Edit** returns to the draft. Only **Submit position** sends a contribution.

A new position supersedes your prior position on that document. Anyone with access to the document may see your words and source strings. Include only information you can share with that audience. A pending proposal has a review ID and leaves the published page unchanged. The reviewer handles approval separately. Approving a proposal and ratifying the company's stance are separate actions.

## What the plugin sends and remembers

**Connection.** The plugin calls the configured endpoint only. It uses Daftari's stateless MCP protocol (`2026-07-28`), `tools/list` and three tools. It requests up to 12 hits with `vault_search`, loads documents with `vault_read` and submits positions with `vault_assert`. Remote hosts require HTTPS. Plain HTTP works only on loopback, for example `http://127.0.0.1:8787/mcp`. Redirects are refused. Each response is bounded to 8 MiB and 25 seconds.

**Local state.** A pasted token stays in the connected tab's session. Disconnect or close the tab to clear its contents and pending draft. The optional checkbox remembers the server address in Obsidian's local storage on this device. Existing [Obsidian secrets](https://docs.obsidian.md/plugins/guides/secret-storage) are shared across plugins in the vault. The plugin never saves the token to plugin settings, reads local notes, embeds remote media or writes company documents into your local notes.

**Server state.** The server can log searches, reads, proposals and writes. The server derives the position's principal from the bearer. `human:obsidian` labels the client in the tool's `agent` field. Look at the principal for personal attribution. Each opened document has its own review ID so incidental browsing stays out of the write's compiled dependencies.

**Revision checks.** Before sending, the plugin rechecks the last version of each explicitly cited vault source you opened in this session and the reviewed target, including its displayed evidence. Bare references are carried as text. Preview says which versions will be checked. These checks are local to this client. `vault_assert` has no caller-supplied `base_version`, so another write can still land between the last check and submission. If a source changed, reopen it and reassess. If confirmation was lost, check current positions and ask the reviewer to check pending proposals before resubmitting. There are no automatic retries.

**Concurrent edits.** When another writer holds the document or a revision check stops the submission, choose **Review changes**. The tab holds your draft while you inspect the latest evidence. Return to the same document and choose **Resume draft**, then preview again. Cancel, disconnect or close the tab to discard a draft. An unconfirmed write has no resubmit shortcut.

## Configure the company server

Run one [authenticated Daftari server](../../docs/deployment.md) against the team vault. Give each employee a separate identity. Merge the relevant entries into `.daftari/config.yaml` and set the token values in the server environment. Below, Asha can propose a position in `policy` and Sam can read that collection.

```yaml
version: 1
tools:
  tier: core
  include: [vault_assert]
roles:
  policy_reader:
    read: [policy]
    write: []
  policy_proposer:
    read: [policy]
    write: [policy]
    propose_only: true
server:
  auth:
    tokens:
      - {env: DAFTARI_ASHA, user: human:asha, role: policy_proposer}
      - {env: DAFTARI_SAM, user: human:sam, role: policy_reader}
```

For a loopback server, start `daftari serve --vault ./team-vault`. For network access, configure TLS termination and `server.transport_security` as described in [deployment](../../docs/deployment.md). Keep an authorized reviewer and the review tools available through your existing operator workflow. A direct contributor needs collection write access. That grant also permits broader edits through other clients. Tool discovery controls the UI. Daftari enforces each request independently. A read-only employee can see the submission button when the tool is advertised and will receive a refusal on submit.

## Verify from the repository root

```sh
node integrations/obsidian/build.mjs
node_modules/.bin/vitest run integrations/obsidian
node_modules/.bin/tsx integrations/obsidian/replay.mts --check
```

The build type-checks the plugin and its tests, then bundles the entry point with the existing esbuild installation. No npm packages ship inside the plugin. Tests use disposable HTTP listeners, five synthetic accounts, and Git auto-commit disabled. The replay prints the source timing and approval cases from the [company memory replay](../../docs/superpowers/results/2026-12-28-company-memory-fixes.md). It takes no vault path or personal credentials.

Use `--check` with the patched server to verify the read revisions, approval routes, retained dissent and conflict counts. Omit the flag to inspect older server behavior. The plugin alone cannot repair server history. For older pending position proposals, review and restage them after the server upgrade. A shadow simulation leaves the live position unchanged.

Plugin 0.1.1 passed 40 checks each in Obsidian Desktop 1.12.7 and 1.16.2 on macOS. Those checks covered sign-in, review of a ruling and dissent, a read-only account, proposed and direct contributions, and disconnect. The HTTP replay also covers the 3.21.0 server. Older servers can lack automatic citation warnings. The absence of a warning never certifies the evidence.
