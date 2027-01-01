// Runs the built CLI against a stub model while a real daftari server holds the
// vault. Requires `npm run build`.

import { execFile, spawn } from "node:child_process";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { afterEach, beforeEach, expect, it } from "vitest";
import { openCaptureStore } from "../../src/capture/store.js";
import { sha256Hex } from "../../src/utils/hash.js";
import { cleanupVault, makeTempVault } from "../helpers/temp-vault.js";

const CLI = resolve("dist/cli.js");
let vault: string;
let work: string;
beforeEach(() => {
  vault = makeTempVault();
  work = mkdtempSync(join(tmpdir(), "capture-e2e-"));
});
afterEach(() => {
  cleanupVault(vault);
  rmSync(work, { recursive: true, force: true });
});

function cli(args: string[], env: Record<string, string>): Promise<{ code: number; out: string }> {
  return new Promise((done) => {
    execFile("node", [CLI, ...args], { env: { ...process.env, ...env } }, (e, stdout, stderr) =>
      done({ code: typeof e?.code === "number" ? e.code : e ? -1 : 0, out: stdout + stderr }),
    );
  });
}

// Every vault file except the index and lock, which the open server owns.
function vaultFiles(): Record<string, string> {
  const out: Record<string, string> = {};
  for (const f of readdirSync(vault, { recursive: true, withFileTypes: true })) {
    if (!f.isFile() || /^(index\.db|process\.lock)/.test(f.name)) continue;
    const path = join(f.parentPath, f.name);
    out[path] = sha256Hex(readFileSync(path, "latin1"));
  }
  return out;
}

it("captures while a session has the vault open, and leaves the vault alone", async () => {
  const requests: string[] = [];
  const model = createServer((req, res) => {
    let body = "";
    req.on("data", (d) => {
      body += d;
    });
    req.on("end", () => {
      requests.push(body);
      const content = JSON.stringify({ claims: [{ statement: "We chose Postgres." }] });
      res.setHeader("content-type", "application/json");
      res.end(
        JSON.stringify({
          model: "stub",
          message: { role: "assistant", content },
          done_reason: "stop",
        }),
      );
    });
  });
  await new Promise<void>((r) => model.listen(0, "127.0.0.1", r));
  const server = spawn("node", [CLI, "--vault", vault], { stdio: ["pipe", "ignore", "pipe"] });
  try {
    let log = "";
    server.stderr.on("data", (d) => {
      log += d;
    });
    // The server writes nothing further once its index is built.
    for (let i = 0; i < 300 && !/indexed \d+ docs|up to date/.test(log); i++) await sleep(100);
    expect(log).toMatch(/indexed \d+ docs|up to date/);
    const config = join(vault, ".daftari", "config.yaml");
    writeFileSync(config, "distill:\n  model: stub\n");
    const before = vaultFiles();

    const secret = `sk-ant-${"api03"}-Ab3dEf6hIj9kLm2nOp5qRs8tUv1w`;
    const session = join(work, "s1.jsonl");
    const message = { role: "user", content: `We chose Postgres. Key ${secret}` };
    writeFileSync(
      session,
      JSON.stringify({ type: "user", timestamp: "2026-12-01T10:00:00.000Z", message }),
    );
    const env = {
      DAFTARI_CAPTURE_DIR: join(work, "capture"),
      DAFTARI_OLLAMA_BASE_URL: `http://127.0.0.1:${(model.address() as AddressInfo).port}/v1`,
    };
    expect((await cli(["capture", "add", session, "--vault", vault], env)).code).toBe(0);
    const ran = await cli(["capture", "run", "--transport", "ollama"], env);
    expect(ran.out).toContain("s1: captured, 1 claim(s), 1 secret(s) removed");
    expect(ran.code).toBe(0);

    expect(requests).toHaveLength(1);
    expect(requests[0]).not.toContain(secret);
    expect(readdirSync(join(work, "capture", "inbox"))).toHaveLength(1);
    expect(vaultFiles()).toEqual(before);
    expect(server.exitCode).toBeNull();
  } finally {
    server.kill();
    model.close();
  }
}, 60_000);

it("saves waiting claims as drafts when a server starts, once", async () => {
  const store = openCaptureStore(join(work, "capture"));
  const deliver = () =>
    store.writeInbox({
      version: 1,
      session_id: "s1",
      vault: realpathSync(vault),
      run_id: "capture-run",
      captured_at: "2026-12-31T10:00:00.000Z",
      from_message: 0,
      to_message: 1,
      claims: [
        {
          claim_key: "abc:postgres-12345678",
          statement: "We chose Postgres.",
          proposed_frontmatter: { title: "We chose Postgres." },
        },
      ],
    });
  mkdirSync(join(vault, ".daftari"), { recursive: true });
  const role = "read: ['*'], write: ['*'], promote: true";
  writeFileSync(join(vault, ".daftari", "config.yaml"), `roles:\n  admin: { ${role} }\n`);
  const inVault = join(vault, "capture");
  const missing = join(work, "missing");
  for (const [dir, expected] of [
    [inVault, "must not be inside a vault"],
    [missing, "capture folder not found"],
    [join(work, "capture"), "1 draft(s) saved, 0 repeat(s)"],
    [join(work, "capture"), "0 draft(s) saved, 1 repeat(s)"],
  ] as const) {
    deliver();
    const server = spawn("node", [CLI, "--vault", vault, "--user", "me", "--role", "admin"], {
      stdio: ["pipe", "ignore", "pipe"],
      env: { ...process.env, DAFTARI_CAPTURE_DIR: dir },
    });
    let log = "";
    server.stderr.on("data", (d) => {
      log += d;
    });
    try {
      for (let i = 0; i < 300 && !log.includes("daftari: capture:"); i++) await sleep(100);
      expect(log).toContain(expected);
    } finally {
      server.kill();
      await new Promise((r) => (server.exitCode === null ? server.once("exit", r) : r(null)));
    }
  }
  expect(readdirSync(join(vault, "captured"))).toHaveLength(1);
  expect([inVault, missing].filter((d) => existsSync(d))).toEqual([]);
}, 90_000);

it("explains a wrong command line and exits 2", async () => {
  const env = { DAFTARI_CAPTURE_DIR: join(work, "capture") };
  for (const args of [
    [],
    ["nope"],
    ["run", "extra"],
    ["run", "--bogus"],
    ["add", "missing.jsonl"],
  ]) {
    expect((await cli(["capture", ...args], env)).code).toBe(2);
  }
  const noDir = await cli(["capture", "run"], { DAFTARI_CAPTURE_DIR: "" });
  expect(noDir.code).toBe(2);
  expect(noDir.out).toContain("DAFTARI_CAPTURE_DIR");
});
