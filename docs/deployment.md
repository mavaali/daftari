# Deployment and access

Daftari has one canonical write boundary: one process owns one writable vault.
Choose how clients reach that process, then configure identity, mounts, and
backups around it.

## Choose an operating mode

| Need | Mode | Command |
|---|---|---|
| One local MCP client | stdio | `daftari --vault ./my-vault --user me --role admin` |
| Several clients sharing one vault | Streamable HTTP | `daftari serve --vault ./my-vault` |
| Continuously distill Google Docs, Notion or Microsoft 365 | Streamable HTTP + integrations | Follow the [integration guide](integrations.md) |
| Read across several vaults while writing to one | federation mounts | Configure `federation.mounts` |
| Write to several independent vaults through one MCP connection | router package | Follow the [multi-vault how-to](multi-vault-howto.md) |

Federation and the router solve different problems. A mount adds read-only
documents to one vault's search space. The router keeps several writable
vaults independent and dispatches calls to the selected server.

## Process ownership

`.daftari/process.lock` records the process serving a vault. Stale
locks whose process no longer exists are replaced automatically. Live holders
follow a stricter policy:

- A new stdio process may replace an existing stdio holder after terminating
  it and waiting briefly. This preserves the single-user desktop workflow.
- A stdio process refuses to replace a live HTTP server.
- A new HTTP server refuses to replace any live holder unless started with
  `--takeover`.

The lock is ephemeral and must not be committed.

## Configure roles

Daftari does not maintain a user database. Roles and collection grants live in
`.daftari/config.yaml`; the server starts with one identity in stdio mode and
resolves one identity per request in HTTP mode.

```yaml
roles:
  analyst:
    read: [competitive-intel, pricing]
    write: [competitive-intel, _drafts]

  curator:
    read: ["*"]
    write: ["*"]
    promote: true

  admin:
    read: ["*"]
    write: ["*"]
    promote: true
    ratify: true
    verify_repo_sources: true
    manage_integrations: true
```

`verify_repo_sources` is separate from vault read access. It permits the role
to check the existence and metadata of `repo:` provenance targets under the
configured `repo_root`; it does not grant arbitrary file reads.

`manage_integrations` is also separate. It permits OAuth connection and webhook
verification management for vault-wide source integrations. Leave it off agent
and reader roles.

`vault_promote` requires both `promote: true` and write access to the
document's collection. For example, a curator who can write only to
`_drafts` cannot promote a draft filed in `pricing`.

`promote` is the only grant that can make a document `canonical`. A role
without it is refused when any write would set `canonical` on a new or
non-canonical document — `vault_write`, `vault_merge` (including a status
inherited from `path_a`), or approving such a staged action with
`vault_ratify`. It may still edit documents that are already canonical.

The grant also covers the way out. Retiring a canonical document —
`vault_deprecate`, `vault_supersede`, `vault_merge` of a canonical source, or a
`vault_write` that changes a canonical document's status — needs `promote`,
matching `vault_unsupersede`, which restores one. Under `vault_ratify` it is the
ratifier's grant that counts. A role with `write` alone can still retire drafts,
and can stage a canonical retirement with `vault_stage_action` for a promoter to
ratify. In the example above, `analyst` cannot retire canonical documents;
`curator` and `admin` can.

On stdio, an explicit `--role` takes precedence. Omitting it uses
`default_role`, set to `admin` by `--init` for local use. The example above
omits that default. Without either setting, or with an unknown role name,
the process runs as a guest with no permissions. HTTP serving ignores
`default_role` and uses `server.auth` instead.

Create a separate role for unattended curation: grant the reads and writes it
needs, but leave `ratify` off so the agent proposes and a human disposes.

## Run locally over stdio

```bash
daftari --vault ./my-vault --user mihir --role admin
```

The MCP client owns the process lifecycle and communicates over stdin/stdout.
Use this mode when one desktop client or agent runtime owns the vault.

Narrow the tool registry for context-sensitive clients:

```yaml
tools:
  tier: standard       # core | standard | full
  include:
    - vault_tension_log
  exclude:
    - vault_status
```

`exclude` wins over `include`. Unknown names warn and are ignored so a config
written for a newer Daftari still loads. Exposure controls `tools/list`; a
client holding a cached tool name can still call any registered tool.

## Run a shared HTTP server

`daftari serve` exposes the same vault over Streamable HTTP:

```bash
daftari serve --vault ./my-vault
daftari serve --vault ./my-vault --bind 0.0.0.0 --port 9000
```

Loopback without auth is the only guest-server configuration. A non-loopback
bind refuses to start unless both authentication and the explicit external-TLS
acknowledgment are configured.

### Static bearer tokens

Put token values in environment variables, never in the YAML file:

```yaml
server:
  transport_security: external
  auth:
    tokens:
      - env: DAFTARI_TOKEN_ETL
        user: agent:etl
        role: curator
```

### OAuth 2.1 resource server

```yaml
server:
  transport_security: external
  auth:
    oauth:
      issuer: https://idp.example.com
      audience: daftari
      jwks_uri: https://idp.example.com/.well-known/jwks.json
      subjects:
        "alice@example.com":
          user: human:alice
          role: analyst
```

### Browser board login

For the `/board` UI in a browser, a password login issues a signed, HttpOnly
session cookie:

```yaml
server:
  auth:
    session:
      signing_key_env: DAFTARI_SESSION_KEY    # >= 32 bytes, random
      credential_env: DAFTARI_BOARD_PASSWORD
      maps_to: { user: human:alice, role: admin }
      lifetime_hours: 12
```

A cookie is accepted only by the server that minted it: it is bound to this
vault and to the configured `maps_to` identity. Still, **use a unique signing
key per deployment** — never reuse one key across vaults, ports, or hosts.

Daftari resolves the bearer on every request. A missing or invalid credential
is a 401; a valid JWT whose subject is not mapped is a 403. Neither falls back
to guest.

#### OAuth discovery for remote MCP clients

ChatGPT, claude.ai, Claude Desktop, Claude mobile, Cowork and Claude Code find
your identity provider through OAuth discovery: a 401 whose
`WWW-Authenticate` header points at an RFC 9728 protected-resource document,
or the document itself at `/.well-known/oauth-protected-resource`. Daftari
publishes both once `server.public_base_url` is set alongside the `oauth`
block:

```yaml
server:
  transport_security: external
  public_base_url: https://vault.example.com      # or https://host/daftari
  auth:
    oauth:
      issuer: https://idp.example.com
      jwks_uri: https://idp.example.com/.well-known/jwks.json
      subjects:
        "alice@example.com":
          user: human:alice
          role: analyst
```

With that config daftari serves

- `GET /.well-known/oauth-protected-resource` and
  `GET /.well-known/oauth-protected-resource/mcp` (the second carries the
  `public_base_url` path prefix when there is one, e.g.
  `/.well-known/oauth-protected-resource/daftari/mcp`), returning
  `{"resource": "<public_base_url>/mcp", "authorization_servers": ["<issuer>"],
  "bearer_methods_supported": ["header"]}`;
- `WWW-Authenticate: Bearer resource_metadata="…"` on every bearer 401
  (`error="invalid_token"` is added when a bearer was presented). The 403 for
  an unmapped subject carries no challenge: no re-authentication fixes a
  missing `subjects` entry.

With discovery enabled, the initial MCP request without credentials returns
401 without consuming the authentication failure budget. The client can
fetch metadata and retry immediately. Daftari accepts the `Bearer` scheme
in any letter case. Invalid credentials still count toward the limit.

Users enter exactly `<public_base_url>/mcp` in their client — no trailing
slash, no explicit `:443`. Both `resource` and the token audience are exact
string matches, so a variant spelling fails sign-in.

`audience` may then be omitted: daftari verifies `aud` against the resource
URL `<public_base_url>/mcp`, which is the value these clients hand the IdP as
the RFC 8707 `resource` parameter. Set `audience` explicitly if your IdP mints
a fixed API identifier instead; daftari warns at startup when it differs from
the published resource. With neither `audience` nor `public_base_url`, serve
refuses to start. Without `public_base_url` but with an explicit `audience`,
serve runs as before and warns that no discovery is published.

Two things stay the operator's: the identity provider must support PKCE
(S256) and either dynamic client registration or client ID metadata
documents, and the reverse proxy must route `/.well-known/oauth-protected-resource*`
to daftari as well as the MCP path. Daftari never issues tokens.

`transport_security: external` means TLS terminates in Caddy, nginx, a load
balancer, or another upstream component. Daftari does not terminate TLS.

`--legacy-http` temporarily enables compatibility with 2025-era MCP clients.
It uses the same per-request identity model and does not reintroduce server-side
sessions.

## Run in a container

The repository `Dockerfile` builds a self-contained image for `daftari serve`:
compiled code, production dependencies (the native SQLite modules are built in
the image), git for the auto-commit layer, and the default embedding model
baked in so a cold start needs no network egress. The process runs as a
non-root user under a pid-1 init.

The vault is not in the image. Mount a persistent volume at `/vault`
containing the markdown files and `.daftari/config.yaml`. The default command
binds `0.0.0.0:8787`, so that config must declare authentication and
`transport_security: external` — TLS terminates at your ingress or reverse
proxy, never in daftari.

```bash
docker build -t daftari .
docker run -p 8787:8787 \
  -v /path/to/my-vault:/vault \
  -e DAFTARI_TOKEN_ETL=… \
  daftari
```

Container notes:

- One replica, always. The single-writer invariant does not survive two
  containers sharing one vault volume: the process lock detects liveness by
  PID, which is meaningless across container boundaries, so a second
  container would silently treat the first's lock as stale. Scale settings
  must pin exactly one replica.
- A lock left behind by a killed container is recovered automatically on the
  next start, including when the replacement process lands on the same PID.
- The SQLite index (`.daftari/index.db`) is ephemeral and rebuilt from
  markdown; losing it to a volume quirk costs a reindex, not data.

## Azure Container Apps

Container Apps fits the model well: built-in HTTPS ingress (satisfying
`transport_security: external`), Azure Files volumes, and scale rules that can
pin a single replica.

Attach an Azure Files share to the environment, then deploy with the vault
mounted:

```bash
az containerapp env storage set \
  --name my-env --resource-group my-rg \
  --storage-name vault-files \
  --azure-file-account-name mystorageacct \
  --azure-file-account-key "$STORAGE_KEY" \
  --azure-file-share-name vault \
  --access-mode ReadWrite

az containerapp create \
  --name daftari --resource-group my-rg --environment my-env \
  --image myregistry.azurecr.io/daftari:latest \
  --ingress external --target-port 8787 \
  --min-replicas 1 --max-replicas 1 \
  --secrets daftari-token=… \
  --env-vars DAFTARI_TOKEN_ETL=secretref:daftari-token
```

Volume mounts are declared in the app's YAML (`az containerapp update
--yaml`). The mount options matter: `nobrl` because SQLite's byte-range locks
misbehave over SMB, `mfsymlinks` for git, and `uid`/`gid` `1000` to match the
image's non-root user:

```yaml
properties:
  template:
    volumes:
      - name: vault
        storageName: vault-files
        storageType: AzureFile
        mountOptions: nobrl,mfsymlinks,uid=1000,gid=1000
    containers:
      - name: daftari
        image: myregistry.azurecr.io/daftari:latest
        volumeMounts:
          - volumeName: vault
            mountPath: /vault
```

Azure specifics:

- Keep the app in single-revision mode (the default). Multiple-revision mode
  can run two replicas against the same vault during a deployment — exactly
  what the one-replica rule above forbids. Even single-revision deployments
  overlap briefly while the new revision passes startup; keep deploys rare and
  off-peak, or stop before starting when strict single-writer matters.
- Seed the share before first start: the vault directory with
  `.daftari/config.yaml` must exist, or use `daftari sync --restore` from a
  storage backend.
- Git and SQLite over SMB are slower than local disk. If write latency hurts,
  the alternative shape is a local (ephemeral) vault restored from object
  storage at startup with `sync_interval_minutes` pushing changes back —
  accepting the sync interval as the durability window.

## Mount another vault read-only

One process can search its writable vault together with mounted read-only
vaults:

```yaml
# Writable vault: .daftari/config.yaml
federation:
  mounts:
    - alias: research
      path: ../research-vault
      index: lexical      # lexical | full
```

The mounted vault grants access in its own config, keyed by the caller's
authenticated identity:

```yaml
# Mounted vault: .daftari/config.yaml
federation:
  principals:
    "human:mihir":
      role: researcher
```

Federated document addresses include the alias, such as
`research:notes/pricing.md`. Search combines ranked results across vaults, but
mounts expose documents only: their tensions, edges, provenance, lint, locks,
and Git state do not cross the boundary. No tool writes under a mounted root.

Mount indexes live inside the writable vault's `.daftari/` directory. Refresh
one with `vault_reindex {"mount":"research"}`. HTTP server mode currently
refuses configs with mounts; federation is stdio-only.

## Back up to object storage

The local Git working copy remains canonical. Storage backends are opaque sync
targets, not alternate databases:

```yaml
storage:
  backend: s3            # fs | s3 | azure
  bucket: team-vault
  region: us-east-1
  # endpoint: https://…  # MinIO, R2, or another S3-compatible endpoint
  # sync_interval_minutes: 15
```

```bash
daftari sync --vault ./my-vault
daftari sync --vault ./my-vault --dry-run
daftari sync --vault ./empty-dir --restore --backend s3 --bucket team-vault
```

Sync includes markdown, `.git`, and durable `.daftari` journals. It excludes
the rebuildable SQLite index and lock files. It also excludes `.git/config` and
`.git/hooks`, because a backup channel must not deliver executable Git
configuration. Re-add remotes and local hooks after restore.

On POSIX, `notes\a.md` is one filename. `notes/a.md` is a file inside a
directory. Sync and restore preserve both. If sync flags an ambiguous or
excluded spelling, rename the file before retrying. Windows cannot restore
a literal backslash in a filename. To move such a backup to Windows,
restore it on POSIX, rename the affected files and sync a fresh backup.

Cloud SDKs are optional peer dependencies. Install the backend in use:

```bash
npm install @aws-sdk/client-s3
# or
npm install @azure/storage-blob
```

Credentials come from each SDK's standard environment chain, never from vault
config. Restore refuses a non-empty target and rebuilds the index after
materializing the vault.

### What Git carries vs what a Daftari backup carries

**Git carries your knowledge; a Daftari backup carries your governance.**

A `git clone` reproduces every document with its status, tier and confidence,
the supersession chain, per-principal positions, ratified org positions, and
the commit history of every applied write and approved proposal. It does not
carry the governance journals in `.daftari/`: open and resolved tensions
(`tensions.md`), pending and rejected proposals, derived and contested edges,
the consumes graph, the provenance log, board dispositions, read/auth
telemetry and distill receipts. `--reindex` cannot regenerate them. On a clone,
reindex warns that the journals are absent, because new `stage-` and
`tension-` IDs restart at `001` and reuse IDs already named in the history.

To move or recover a vault with its governance intact, use `daftari sync` and
`daftari sync --restore`. They carry the markdown, `.git` (minus config and
hooks) and every durable journal, keep owner-only (`0600`) files owner-only,
and rebuild the index.

The rebuildable index and locks are gitignored and never synced; the
governance journals, including `tensions.md`, `board-dispositions.jsonl` and
`distill-receipts.jsonl`, are gitignored and synced; `.daftari/config.yaml` is
yours to commit. The vault `.gitignore` template lists the ignored files.
`daftari import`, and `daftari serve` with integrations configured, append any
rule an older vault `.gitignore` lacks. Appending a rule never untracks a file
that is already committed. If you committed journals before this, stop
tracking them with `git rm --cached .daftari/tensions.md` (and the same for any
other journal), then commit.

`daftari asof` reads past state from git, so it reports tension state at an
older commit as unknown unless that commit contains `.daftari/tensions.md`.

## Connect Google Docs or Notion

Source integrations are a `daftari serve` capability. They use deployment-owned
OAuth clients, encrypted local connector state, webhook-first change delivery
when public HTTPS is configured, and polling as a retry/fallback path. Changed
sources enter the staged distillation pipeline and are never auto-ratified.

See [source integrations](integrations.md) for configuration,
callback registration, connection, Notion verification, retention, and failure
behavior.

For a reverse-proxied public callback, set `server.trusted_proxies` to the
proxy's CIDR(s) so `X-Forwarded-For` is honored only from it; otherwise leave
the list empty.

## Deployment checklist

- Use an absolute vault path.
- Keep `.daftari/process.lock`, SQLite indexes, and lock databases out of Git.
- Define the least-privileged role each client needs.
- Keep `ratify` off unattended agent roles.
- Keep bearer-token values out of config and version control.
- Give every deployment its own session signing key.
- Terminate TLS upstream before any non-loopback bind.
- Test a bad credential and an unmapped OAuth subject before exposing the
  service.
- Run `daftari sync --dry-run` before the first backup.
- Test restore into a new empty directory; an untested backup is not a recovery
  plan.
- If integrations are enabled, back up the encryption key separately and test
  both provider callbacks before enabling webhooks.

## Related guides

- [Getting started](getting-started.md) — local stdio setup.
- [Multi-vault how-to](multi-vault-howto.md) — several writable vaults.
- [Adopting existing notes](adoption.md) — local and cloud-synced wikis.
- [Source integrations](integrations.md) — OAuth, continuous
  distillation, webhooks, and local retention.
- [Privacy](../PRIVACY.md) — data and network boundaries.
