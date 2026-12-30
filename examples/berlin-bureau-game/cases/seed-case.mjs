// Build a disposable player vault without the answer keys or author commentary.
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { dump } from "js-yaml";

const cases = dirname(fileURLToPath(import.meta.url));
const repo = resolve(process.env.DAFTARI_REPO || join(cases, "../../.."));
const dist = path => import(pathToFileURL(join(repo, "dist", path)).href);
const { reindexVault } = await dist("search/reindex.js");
const { addTension, listTensions } = await dist("curation/tension.js");
const { parseDocument } = await dist("frontmatter/parser.js");

function check(result) {
  if (!result.ok) throw result.error;
  return result.value;
}

// The case designer's files predate Daftari's required metadata. Keep the
// fictional dates and all original fields. A common filing default avoids
// giving the player a second, artificial way to rank the source reports.
function fileReport(file, collection, date) {
  const { raw, content } = check(parseDocument(readFileSync(file, "utf8")));
  const created = raw.created ?? raw.decided_on ?? date;
  const header = {
    domain: "accumulation", collection, status: "canonical", confidence: "medium",
    created, updated: created, updated_by: "agent:berlin-bureau-seed",
    provenance: ["assessments", "tensions"].includes(collection) ? "synthesized" : "direct",
    ...raw,
  };
  return "---\n" + dump(header, { lineWidth: -1 }) + "---\n" + content;
}

export async function seedCase(id, folders, tension) {
  const target = process.argv[2]
    ? resolve(process.argv[2])
    : mkdtempSync(join(tmpdir(), `berlin-bureau-case${id}-`));
  mkdirSync(target, { recursive: true });
  if (readdirSync(target).length) {
    console.error("Choose an empty directory or omit the path for a fresh case.");
    process.exit(1);
  }

  const source = join(cases, `case-${id}-vault`);
  for (const folder of folders) {
    mkdirSync(join(target, folder));
    for (const file of readdirSync(join(source, folder), { withFileTypes: true })) {
      if (file.isFile() && file.name.endsWith(".md")) {
        const path = join(source, folder, file.name);
        writeFileSync(join(target, folder, file.name), fileReport(path, folder, tension.date));
      }
    }
  }

  mkdirSync(join(target, ".daftari"));
  writeFileSync(join(target, ".daftari/config.yaml"), dump({
    version: 1,
    vault_name: `berlin-bureau-case-${id}`,
    roles: {
      player: { read: ["*"], write: ["_notes"] },
      admin: { read: ["*"], write: ["*"], promote: true, ratify: true },
    },
    schema_extensions: { source_reliability: { type: "string", pattern: "^[A-F][1-6]$" } },
    indexed_fields: ["source_reliability"],
  }));

  const index = check(await reindexVault(target, { lexicalOnly: true }));
  if (index.skipped.length || index.invalidFrontmatter.length) {
    console.error("Check the case files before playing.", index.skipped, index.invalidFrontmatter);
    process.exit(1);
  }
  const entry = check(await addTension(target, {
    ...tension, kind: "factual", loggedBy: `agent:berlin-bureau-case${id}-seed`,
  }));
  const saved = check(await listTensions(target, "unresolved")).find(t => t.id === entry.id);
  if (!saved || saved.sourceA !== tension.sourceA || saved.sourceB !== tension.sourceB) {
    throw Error("The opening tension is missing a report.");
  }

  console.log("[seed] target vault:", target);
  console.log(index.documentCount, "documents indexed");
  console.log(entry.id, "·", entry.kind, "·", entry.status);
  const server = {
    command: process.execPath,
    args: [join(repo, "dist/cli.js"), "--vault", target, "--user", "player", "--role", "player"],
  };
  console.log("MCP client configuration for this copy");
  console.log(JSON.stringify({ mcpServers: { "berlin-game": server } }, null, 2));
}
