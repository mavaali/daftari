# Contributing to Daftari

Thanks for your interest in Daftari. This guide covers how to set up, the
conventions the codebase follows, and how to get a change merged.

## Development setup

```bash
git clone https://github.com/mavaali/daftari.git
cd daftari
npm install
```

`npm install` runs the `prepare` script, which installs the Git pre-commit hook
(via Husky). The hook runs Biome on staged files before each commit.

## Commands

| Command | What it does |
|---------|--------------|
| `npm run build` | Compile TypeScript to `dist/` |
| `npm test` | Run the Vitest suite |
| `npm run dev` | Run the MCP server in watch mode against `test/fixtures/sample-vault` |
| `npm run lint` | Check formatting and lint with Biome |
| `npm run lint:fix` | Apply Biome's safe fixes |

Before opening a pull request, `npm run build`, `npm run lint`, and `npm test`
must all pass. CI runs the same three on Node 20 and 22.

## Code conventions

- **Functions and types, no classes.** Daftari is written as plain functions
  and TypeScript types.
- **Errors are values.** Tool handlers and storage functions return
  `Result<T, Error>` rather than throwing — surface failures as values so
  callers branch explicitly.
- **Frontmatter is the metadata layer.** Every document is a markdown file with
  a YAML frontmatter block. There is no metadata store outside frontmatter.
- **The SQLite index is derived.** `.daftari/index.db` holds nothing the
  markdown files don't; it can be rebuilt from them at any time.
- **Git is the version layer.** Every write auto-commits. Don't add a separate
  versioning mechanism.
- **Tests mirror `src/`.** Every tool and module has a test file at the
  corresponding path under `test/`. Tests exercise real behavior — prefer real
  files and a real index over mocks.

## Commits

This project uses [Conventional Commits](https://www.conventionalcommits.org/):
`feat:`, `fix:`, `chore:`, `docs:`, `refactor:`, `test:`. Keep each commit
focused on one change.

## Pull requests

1. Branch off `main`.
2. Make your change with tests; keep `build`, `lint`, and `test` green.
3. Open a PR against `main`. Describe what changed and why, and include a test
   plan. CI must pass before merge.

### Requesting a Beads review

Start the PR description with a standalone line. Keep it when using
`gh pr create --body` or `--body-file`.

```text
Bead: `<bead_id>`
```

1. Replace the placeholder with the shared review ID (`mavaali-beads-*`) if
   you have one. If you only have a local `daftari-*` ID, start with that.
   List concrete acceptance criteria in the PR so the reviewer can check
   each outcome. Keep GitHub issue links on separate lines.
2. Ask a maintainer to DM **Mavaali** in Slack with the PR link. A GitHub
   review request alone doesn't create a shared review bead. Maintainers
   can use this message:

   > Please review [PR URL]. Reuse the matching shared bead or create one
   > from the PR's acceptance criteria if none exists. Put its Bead line
   > first, preserve any local Bead line, and run the independent review
   > as `mavaali-reviewer`. Reply with the bead ID and verdict.

3. Verify the PR description starts with the returned shared ID. Keep any
   local ID on its own line below it. Never guess an ID by changing its
   prefix. Check the PR for a verdict from `mavaali-reviewer` on
   the latest commit. A pending request or passing CI alone doesn't confirm
   that the review ran.

For a larger feature, a short design note in `docs/plans/` is welcome — it makes
review faster and records the reasoning behind the change.

## Releasing (maintainers)

Releases are tag-driven and publish to npm via
[trusted publishing](https://docs.npmjs.com/trusted-publishers) (GitHub
Actions OIDC) — no npm token exists anywhere, and account MFA stays enforced
for humans. `.github/workflows/release.yml` runs lint, build, and the full
test suite, verifies the tag matches `package.json`, then publishes with
provenance.

1. Open a release PR that bumps `version` in `package.json` and updates
   `CHANGELOG.md`. Run `npm run build && npm run sync:release` to update
   `server.json` and `manifest.json` in the same PR.
2. Merge it, then tag the merge commit and push the tag:

   ```bash
   git tag v1.31.0
   git push origin v1.31.0
   ```

The same tag creates the GitHub Release page and attaches the `.mcpb`
desktop bundle to it. daftari.dev points Claude Desktop users at the latest
release for that file. If the `pack-mcpb` or `attach-mcpb` job fails, re-run
it, or run `npm run pack:mcpb` on an Apple silicon Mac and upload the file
with `gh release upload`.

Packing ends with a search run against the finished bundle under Node and
Electron. When Claude Desktop moves to a newer Electron, raise
`ELECTRON_VERSION` in `scripts/smoke-mcpb.mjs`.

After npm publishes, the `mcp-registry` job checks the exact public package
name, version and `mcpName` before logging in. It waits up to ten minutes
across npm visibility checks and MCP retries. Only an explicitly retryable
npm `package_version_not_found` response triggers another submission. If the
wait expires, confirm the version is visible on npm and rerun only
`mcp-registry`. Leave the existing tag, npm publication and GitHub release intact.

One-time npmjs.com setup: package settings → Publishing access → add a
Trusted Publisher (GitHub Actions, repository `mavaali/daftari`, workflow
`release.yml`), then choose "Require two-factor authentication and disallow
tokens" so OIDC is the only non-interactive publish path.

## Reporting issues

Bugs and feature ideas go to
[GitHub Issues](https://github.com/mavaali/daftari/issues).

## License

By contributing, you agree that your contributions are licensed under the MIT
License, the same as the project.
