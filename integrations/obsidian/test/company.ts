import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { startHttpServer, validateServeStartup } from "../../../src/serve/index.js";
import { vaultReindex } from "../../../src/tools/search.js";
import { loadConfig } from "../../../src/utils/config.js";

const testKeys = {
  READER: "reader",
  SALES: "sales",
  OPS: "ops",
  FIELD: "field",
  REVIEWER: "reviewer",
};

// One process, five individual identities. Keep tests independent of user vaults,
// model providers, credentials, and Git, including when run from a worktree.
export async function company(tier = "full", requireRun = false, keys = testKeys) {
  const root = mkdtempSync(join(tmpdir(), "daftari-obsidian-"));
  const folder = (name: string) => mkdirSync(join(root, name));
  const put = (path: string, body: string) => writeFileSync(join(root, path), body);
  folder(".daftari");
  folder("policy");
  folder("finance");
  put(
    ".daftari/config.yaml",
    `version: 1
auto_commit: false
${
  requireRun
    ? `visibility: shared
leak_gate:
  mode: refuse
  session_ledger_path: ${JSON.stringify(join(root, ".daftari", "test-ledger.jsonl"))}`
    : ""
}
tools:
  tier: ${tier}
roles:
  reader:
    read: [policy]
    write: []
  contributor:
    read: [policy]
    write: [policy]
  proposer:
    read: [policy]
    write: [policy]
    propose_only: true
  reviewer:
    read: ["*"]
    write: ["*"]
    ratify: true
    promote: true
server:
  auth:
    tokens:
      - {env: READER, user: human:sam, role: reader}
      - {env: SALES, user: human:asha, role: contributor}
      - {env: OPS, user: human:li, role: contributor}
      - {env: FIELD, user: human:dev, role: proposer}
      - {env: REVIEWER, user: human:jo, role: reviewer}
`,
  );
  const note = (title: string, body: string, extras = "", collection = "policy") =>
    `---
title: "${title}"
collection: ${collection}
domain: accumulation
status: canonical
confidence: high
provenance: direct
created: 2025-03-01
updated: 2025-03-01
updated_by: human:jo
${extras}---

${body}
`;
  put(
    "policy/returns.md",
    note(
      "Atlas returns",
      "Atlas customers have 30 days to return a device.",
      "sources: [policy/terms.md]\npositions: []\n",
    ),
  );
  put(
    "policy/terms.md",
    note(
      "Atlas terms",
      "Pilot terms expire on April 1.",
      "valid_from: 2025-03-01\nvalid_until: 2025-04-01\nttl_days: 14\n",
    ),
  );
  put("finance/forecast.md", note("Atlas forecast", "Atlas margin estimates.", "", "finance"));
  try {
    const cfg = loadConfig(root);
    if (!cfg.ok) throw cfg.error;
    if (cfg.value.autoCommit) throw new Error("Test vault must have auto_commit disabled");
    const gate = validateServeStartup(cfg.value, "127.0.0.1", keys);
    if (!gate.ok) throw new Error(gate.error);
    const indexed = await vaultReindex(root);
    if (!indexed.ok) throw indexed.error;
    const server = await startHttpServer(root, cfg.value, gate.tokens, "127.0.0.1", 0);
    return {
      root,
      url: `http://127.0.0.1:${server.port}/mcp`,
      async close() {
        try {
          await server.close();
        } finally {
          rmSync(root, { recursive: true, force: true });
        }
      },
    };
  } catch (error) {
    rmSync(root, { recursive: true, force: true });
    throw error;
  }
}
