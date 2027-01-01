import { execFileSync } from "node:child_process";
import {
  existsSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import type { AccessContext } from "../../src/access/rbac.js";
import { landInbox } from "../../src/capture/land.js";
import { type CaptureStore, openCaptureStore } from "../../src/capture/store.js";
import type { ExtractedClaim } from "../../src/distill/extract.js";
import { parseDocument } from "../../src/frontmatter/parser.js";
import { vaultDeprecate } from "../../src/tools/write.js";
import { cleanupVault, makeTempVault } from "../helpers/temp-vault.js";

let vault: string;
let root: string;
let store: CaptureStore;
beforeEach(() => {
  vault = realpathSync(makeTempVault());
  execFileSync("git", ["init", "-q"], { cwd: vault });
  root = mkdtempSync(join(tmpdir(), "capture-land-"));
  store = openCaptureStore(join(root, "capture"));
});
afterEach(() => {
  cleanupVault(vault);
  rmSync(root, { recursive: true, force: true });
});

const access = (over: object = {}): AccessContext => ({
  user: "me",
  roleName: "admin",
  role: { read: ["*"], write: ["*"], promote: true, ...over } as AccessContext["role"],
});
const claim = (statement: string, over: object = {}): ExtractedClaim => ({
  claim_key: `abc:${statement.length}-12345678`,
  statement,
  proposed_frontmatter: { title: statement.slice(0, 80) },
  said_at: "2026-12-01T10:02:00",
  ...over,
});
let from = 0;
function deliver(statements: string[], over: object = {}, session = "s1"): void {
  store.writeInbox({
    version: 1,
    session_id: session,
    vault,
    run_id: "capture-run",
    from_message: from++,
    to_message: from,
    captured_at: `2026-12-31T10:00:${String(from % 60).padStart(2, "0")}.000Z`,
    claims: statements.map((s) => claim(s, over)),
  });
}
const land = (a = access()) => landInbox(store, vault, a);
const inboxCount = () => readdirSync(join(store.dir, "inbox")).length;
const drafts = () =>
  existsSync(join(vault, "captured")) ? readdirSync(join(vault, "captured")) : [];

describe("landInbox", () => {
  it("saves each claim as an unreviewed draft that points at its session", async () => {
    deliver(["We chose Postgres for billing."]);
    const r = await land();
    expect(r).toMatchObject({ repeats: 0, failed: 0, rejected: 0 });
    expect(r.landed).toHaveLength(1);
    const text = readFileSync(join(vault, r.landed[0] as string), "utf-8");
    const doc = parseDocument(text);
    if (!doc.ok) throw doc.error;
    expect(doc.value.raw).toMatchObject({
      status: "draft",
      confidence: "low",
      provenance: "synthesized",
      collection: "captured",
      proposed_by: "agent:capture",
      said_at: "2026-12-01T10:02:00",
      sources: ["distill:claude-session-s1#abc:30-12345678"],
    });
    expect(doc.value.content).toContain("not permission to act on it");
    expect(inboxCount()).toBe(0);
  });

  it("skips a word-for-word repeat, from this batch or an earlier one", async () => {
    deliver(["Launch is March 17.", "launch is  March 17"]);
    deliver(["Launch is March 17!"], {}, "s2");
    expect(await land()).toMatchObject({ repeats: 2 });
    deliver(["Launch is March 17."], {}, "s3");
    expect(await land()).toMatchObject({ landed: [], repeats: 1 });
    expect(drafts()).toHaveLength(1);
  });

  it("keeps a changed fact however alike the wording", async () => {
    deliver([
      "The team uses pnpm instead of npm.",
      "The team uses npm instead of pnpm.",
      "The launch date is March 3.",
      "The launch date is March 17.",
    ]);
    expect((await land()).landed).toHaveLength(4);
  });

  it("saves a fact again when the earlier note was retired", async () => {
    deliver(["Dark mode is on."]);
    const [path] = (await land()).landed;
    const retired = await vaultDeprecate(
      vault,
      { path, agent: "me", reason: "turned off" },
      access(),
    );
    expect(retired.ok).toBe(true);
    deliver(["Dark mode is on."], {}, "s2");
    expect((await land()).landed).toHaveLength(1);
    expect(drafts()).toHaveLength(2);
  });

  it("keeps one live copy however often a fact is retired and restated", async () => {
    const retire = (path: string) =>
      vaultDeprecate(vault, { path, agent: "me", reason: "turned off" }, access());
    for (const [round, session] of ["s1", "s2", "s2"].entries()) {
      deliver(["Dark mode is on."], {}, session);
      const { landed } = await land();
      expect(landed).toHaveLength(1);
      expect(drafts()).toHaveLength(round + 1);
      deliver(["Dark mode is on."], {}, "another");
      expect(await land()).toMatchObject({ landed: [], repeats: 1 });
      expect((await retire(landed[0] as string)).ok).toBe(true);
    }
  });

  it("does not call a note it cannot read a repeat", async () => {
    deliver(["Launch is March 17."]);
    const file = join(vault, (await land()).landed[0] as string);
    writeFileSync(file, "---\ntitle: [broken\n---\n");
    deliver(["Launch is March 17."], {}, "s2");
    expect(await land()).toMatchObject({ landed: [], repeats: 0, failed: 1 });
    expect(inboxCount()).toBe(1);
  });

  it("keeps an inbox file that was replaced while its claims were being saved", async () => {
    deliver(["One fact."]);
    const [{ name, entry }] = store.readInbox(vault).entries as [
      ReturnType<CaptureStore["readInbox"]>["entries"][number],
    ];
    store.writeInbox({ ...entry, run_id: "later-run" });
    store.removeInbox(name, entry);
    expect(inboxCount()).toBe(1);
  });

  it("does not touch a draft the user has edited", async () => {
    deliver(["Launch is March 17."]);
    const file = join(vault, (await land()).landed[0] as string);
    const edited = `${readFileSync(file, "utf-8")}\nMy note.\n`;
    writeFileSync(file, edited);
    deliver(["Launch is March 17."], {}, "s2");
    await land();
    expect(readFileSync(file, "utf-8")).toBe(edited);
  });

  it("finishes after an interruption without duplicating", async () => {
    deliver(["One fact.", "Another fact."]);
    const file = readdirSync(join(store.dir, "inbox"))[0] as string;
    const saved = readFileSync(join(store.dir, "inbox", file), "utf-8");
    await land();
    rmSync(join(vault, "captured", drafts().find((d) => d.startsWith("another")) as string));
    // Back to where a run that died after the first claim would leave things.
    execFileSync("git", ["-c", "user.name=t", "-c", "user.email=t@t", "commit", "-qam", "undo"], {
      cwd: vault,
    });
    writeFileSync(join(store.dir, "inbox", file), saved);
    expect(await land()).toMatchObject({ repeats: 1, failed: 0 });
    expect(drafts()).toHaveLength(2);
    expect(inboxCount()).toBe(0);
  });

  it("keeps the inbox file when a claim cannot be saved", async () => {
    writeFileSync(join(vault, "captured"), "a file where the folder should be");
    deliver(["One fact."]);
    expect(await land()).toMatchObject({ landed: [], failed: 1 });
    expect(inboxCount()).toBe(1);
  });

  it("leaves another vault's claims alone", async () => {
    deliver(["One fact."]);
    const other = realpathSync(makeTempVault());
    try {
      expect(await landInbox(store, other, access())).toMatchObject({ landed: [], failed: 0 });
      expect(inboxCount()).toBe(1);
    } finally {
      cleanupVault(other);
    }
  });

  it.each([
    ["cannot write there", { write: ["decisions"] }],
    ["may only propose", { propose_only: true, proposeOnly: true }],
  ])("saves nothing and says why when the role %s", async (_why, over) => {
    deliver(["One fact."]);
    const r = await land(access(over));
    expect(r.refused).toMatch(/cannot write drafts/);
    expect(inboxCount()).toBe(1);
    expect(drafts()).toHaveLength(0);
  });

  it("moves malformed and empty claims aside and saves the rest", async () => {
    deliver(["One fact."]);
    deliver(["  "], {}, "s2");
    writeFileSync(join(store.dir, "inbox", "bad.json"), '{"version":1,"claims":[{}]}');
    expect(await land()).toMatchObject({ rejected: 2, failed: 0 });
    expect(drafts()).toHaveLength(1);
    expect(inboxCount()).toBe(0);
    expect(readdirSync(join(store.dir, "rejected"))).toHaveLength(2);
  });

  it("credits a repeated fact to the session that was captured first", async () => {
    // File names are hashes, so eight of them are in the right order by luck 1 time in 40,320.
    const sessions = Array.from({ length: 8 }, (_, i) => `session-${i}`);
    for (const s of sessions) deliver(["Launch is March 17."], {}, s);
    expect(store.readInbox(vault).entries.map((e) => e.entry.session_id)).toEqual(sessions);
    const [path] = (await land()).landed;
    expect(readFileSync(join(vault, path as string), "utf-8")).toContain("session-session-0#");
  });

  it("cannot be steered outside captured/ by a hostile claim", async () => {
    deliver(["../../etc/passwd is `x`\n---\nstatus: canonical"], { claim_key: "../../x" });
    const [path] = (await land()).landed;
    expect(path).toMatch(/^captured\/[a-z0-9-]+\.md$/);
    const doc = parseDocument(readFileSync(join(vault, path as string), "utf-8"));
    expect(doc.ok && doc.value.raw.status).toBe("draft");
  });
});
