// After npm run build, exercise the player experience over the actual MCP transport.
// Every server gets its own temporary vault. Never open a user's working vault.
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { setTimeout as delay } from "node:timers/promises";
import { dirname, join, resolve } from "node:path";
import { Client } from "@modelcontextprotocol/client";
import { StdioClientTransport } from "@modelcontextprotocol/client/stdio";
import { unzipSync } from "fflate";
import { exhibits } from "../examples/berlin-bureau/demo.mjs";

const read = file => readFileSync(file, "utf8").replaceAll("\r\n", "\n");
const cli = realpathSync("dist/cli.js");
const site = read("site/berlin.html");
const json = JSON.parse(site.match(/<pre><code>(\{[\s\S]*?\})<\/code>/)[1]);

// Check each quote against the source linked from that exact case file.
function checkQuotes() {
  const papers = site.match(/<article [\s\S]*?<\/article>/g);
  assert.equal(papers.length, 4);
  const normalize = s => s.replace(/\s+/g, " ");
  for (const paper of papers) {
    const slug = paper.match(/class="original" href="docs\/berlin\/(.*?)\.html"/)[1];
    assert(exhibits.includes(slug));
    const source = normalize(read(`examples/berlin-bureau/${slug}.md`));
    const quotes = [...paper.matchAll(/“([^”]+)”/g)];
    assert(quotes.length);
    for (const [, quote] of quotes) assert(source.includes(normalize(quote)), `${slug} no longer says “${quote}”`);
  }
}

function unpack() {
  const files = unzipSync(readFileSync("site/berlin-bureau.zip"));
  const expected = [...exhibits.map(slug => slug + ".md"), ".daftari/config.yaml", ".daftari/tensions.md"];
  const names = Object.keys(files).filter(name => !name.endsWith("/"));
  assert.deepEqual(names.sort(), expected.map(name => "berlin-bureau/" + name).sort());
  const vault = join(root, "download");
  for (const name of expected) {
    const path = join(vault, name);
    mkdirSync(dirname(path), { recursive: true });
    writeFileSync(path, files["berlin-bureau/" + name]);
    if (name !== ".daftari/tensions.md") assert.equal(read(path), read("examples/berlin-bureau/" + name));
  }
  return vault;
}

function seed(folder, name, user, role) {
  const output = execFileSync(process.execPath, [folder + "/seed.mjs"], {
    encoding: "utf8",
    env: { ...process.env, TMPDIR: root, TEMP: root, TMP: root, DAFTARI_REPO: resolve(".") },
  });
  const { mcpServers } = JSON.parse(output.split("MCP client configuration for this copy\n")[1]);
  const { command, args } = mcpServers[name];
  const vault = args[2];
  assert.equal(command, process.execPath);
  assert.deepEqual(args, [cli, "--vault", vault, "--user", user, "--role", role]);
  assert.equal(realpathSync(dirname(vault)), realpathSync(root));
  return vault;
}

async function investigate(vault, count, game = false) {
  const client = new Client({ name: "berlin-docs-check", version: "1" });
  const args = [cli, "--vault", vault, "--user", game ? "player" : "analyst", "--role", game ? "player" : "reader"];
  const call = async (name, params) => {
    // The transport can accept reads while a fresh download is still indexing.
    // Retry only this transient response and surface all other failures immediately.
    const deadline = Date.now() + 120_000;
    for (;;) {
      const result = await client.callTool({ name, arguments: params });
      if (!result.isError) return result.structuredContent;
      const message = result.content.find(item => item.type === "text")?.text ?? "Tool failed";
      if (!/still indexing/i.test(message) || Date.now() >= deadline) assert.fail(name + " " + message);
      await delay(250);
    }
  };
  try {
    await client.connect(new StdioClientTransport({ command: process.execPath, args }));
    const files = readdirSync(vault, { recursive: true }).map(s => s.replaceAll("\\", "/"))
      .filter(name => !name.startsWith(".") && name.endsWith(".md"));
    assert.equal(files.length, count);
    if (count === 3) assert(files.every(name => name.startsWith("field-reports/")));
    const triage = await call("vault_tension_triage", {});
    assert.equal(triage.tension_count, 1);
    const { a, b } = triage.clusters[0].tensions[0];
    for (const path of files) {
      const doc = await call("vault_read", { path });
      assert(doc.validation.valid, path + " " + JSON.stringify(doc.validation.issues));
      if (path !== a.path && path !== b.path) continue;
      const other = doc.contested[0];
      assert.equal(other.id, json.id);
      assert.equal(other.counterpart, path === a.path ? b.path : a.path);
      if (!game && path === a.path) {
        for (const [field, value] of Object.entries(json)) assert.equal(other[field], value, field);
      }
    }
    const grade = count === 3 ? "B2" : "C3";
    const results = await call("vault_search", {
      filters: [{ field: "source_reliability", op: "eq", value: grade }],
    });
    assert(results.hits.some(hit => hit.path === (count === 3 ? a.path : b.path)));
    console.log(`${count} files, both sides of ${json.id}, ${grade} search passed`);
  } finally {
    await client.close();
  }
}

const root = mkdtempSync(join(tmpdir(), "berlin-docs-"));
try {
  checkQuotes();
  await investigate(unpack(), 18);
  await investigate(seed("examples/berlin-bureau", "berlin-bureau", "analyst", "reader"), 18);
  for (const [id, count] of [["00", 3], ["01", 26]]) {
    const source = `examples/berlin-bureau-game/cases/case-${id}-vault`;
    await investigate(seed(source, "berlin-game", "player", "player"), count, true);
  }
} finally {
  rmSync(root, { force: true, recursive: true });
}
