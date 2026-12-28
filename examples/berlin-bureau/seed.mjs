#!/usr/bin/env node
// Run after npm run build. No argument creates a disposable MCP demo with a reader role.
// A supplied directory must already contain the reports. Never replace its config.
import { copyFileSync, existsSync, mkdirSync, mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { addTension, listTensions } from "../../dist/curation/tension.js";
import { disagreement, exhibits } from "./demo.mjs";
import { reindexVault } from "../../dist/search/reindex.js";

const here = dirname(fileURLToPath(import.meta.url));
const { sourceA, sourceB } = disagreement;
const fresh = !process.argv[2];
const vault = fresh ? mkdtempSync(join(tmpdir(), "berlin-bureau-")) : resolve(process.argv[2]);

if (fresh) {
  // Keep instructions, scripts and any local index or logs out of search results.
  mkdirSync(join(vault, ".daftari"));
  copyFileSync(join(here, ".daftari/config.yaml"), join(vault, ".daftari/config.yaml"));
  for (const slug of exhibits) {
    const file = slug + ".md";
    mkdirSync(join(vault, dirname(file)), { recursive: true });
    copyFileSync(join(here, file), join(vault, file));
  }
}

function check(result) {
  if (result.ok) return result.value;
  console.error(result.error.message);
  process.exit(1);
}

console.log("Berlin Bureau ·", vault);
if (![sourceA, sourceB].every(path => existsSync(join(vault, path)))) {
  console.error("This vault needs both AMBER reports. Run without a path for a fresh copy.");
  process.exit(1);
}
const previous = check(await listTensions(vault));
if (previous.some(t => [t.sourceA, t.sourceB].includes(sourceA) && [t.sourceA, t.sourceB].includes(sourceB))) {
  console.error("These reports already have a tension. Run without a path to replay the case.");
  process.exit(1);
}

// A lexical index lets a first-time reader run the demo without a model download.
// Preserve the original full reindex behavior for an existing vault.
const index = check(await reindexVault(vault, { lexicalOnly: fresh }));
if (index.skipped.some(doc => [sourceA, sourceB].includes(doc.path)) ||
    (fresh && (index.skipped.length > 0 || index.invalidFrontmatter.length > 0))) {
  console.error("Check the case files before logging the tension.", index.skipped, index.invalidFrontmatter);
  process.exit(1);
}
console.log(index.documentCount, "documents indexed");

const entry = check(await addTension(vault, disagreement));
const saved = check(await listTensions(vault, "unresolved")).find(t => t.id === entry.id);
if (!saved || saved.kind !== "factual" || saved.sourceA !== sourceA || saved.sourceB !== sourceB) {
  console.error("The saved tension does not match both AMBER reports.");
  process.exit(1);
}
console.log(saved.id, "·", saved.kind, "·", saved.status);
console.log(" A ", saved.claimA, "\n B ", saved.claimB);
console.log("Read the log at", join(vault, ".daftari/tensions.md"));
if (fresh) {
  console.log("\nMCP client configuration for this copy");
  const server = {
    command: process.execPath,
    args: [resolve(here, "../../dist/cli.js"), "--vault", vault, "--user", "analyst", "--role", "reader"],
  };
  console.log(JSON.stringify({ mcpServers: { "berlin-bureau": server } }, null, 2));
}
