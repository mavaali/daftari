import { mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { CAPTURE_SYSTEM } from "../../src/capture/prompt.js";
import { type CaptureStore, type InboxEntry, openCaptureStore } from "../../src/capture/store.js";
import { runCapture, type WorkerDeps } from "../../src/capture/worker.js";
import type { ResolvedDistill } from "../../src/distill/index.js";
import type { LlmClient } from "../../src/eval/llm.js";
import { err, ok } from "../../src/frontmatter/types.js";

const KEY = `sk-ant-${"api03"}-Ab3dEf6hIj9kLm2nOp5qRs8tUv1w`;
let root: string;
let store: CaptureStore;
let sent: string[];
let systems: Set<string>;
let reply: (user: string) => string[] | "error" | "garbled";
let day: string;
let maxLlmCalls: number;
let inCallInputCap: number;

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), "capture-worker-"));
  store = openCaptureStore(join(root, "capture"));
  mkdirSync(join(root, "vault"));
  sent = [];
  systems = new Set();
  reply = () => ["We chose Postgres for billing."];
  day = "2026-12-31";
  maxLlmCalls = 100;
  inCallInputCap = 16000;
});
afterEach(() => rmSync(root, { recursive: true, force: true }));

const client = {
  completeJson: async (o: { user: string; system: string }) => {
    sent.push(o.user);
    systems.add(o.system);
    const r = reply(o.user);
    if (r === "error") return err({ kind: "runtime", message: `could not parse: ${o.user}` });
    if (r === "garbled") {
      return err({ kind: "llm", message: "bad JSON", retryable: false, answered: true });
    }
    const claims = r.map((statement) => ({ statement, source_ts: ["2026-12-01T10:00:00"] }));
    return ok({
      text: "",
      input_tokens: 1,
      output_tokens: 1,
      stop_reason: "end_turn",
      parsed: { claims },
    });
  },
} as unknown as LlmClient;

const run = (over: Partial<WorkerDeps> = {}) =>
  runCapture(store, {
    resolveClient: () =>
      ok({
        client,
        config: { model: "stub", maxLlmCalls, inCallInputCap },
        transport: "ollama",
      } as unknown as ResolvedDistill),
    now: () => new Date(`${day}T12:00:00.000Z`),
    ...over,
  });

function transcript(id: string, texts: string[]): void {
  const lines = texts.map((text, i) =>
    JSON.stringify({
      type: "user",
      timestamp: new Date(Date.UTC(2026, 11, 1, 10, 0, i)).toISOString(),
      message: { role: "user", content: text },
    }),
  );
  writeFileSync(join(root, `${id}.jsonl`), lines.join("\n"));
}
function queue(id: string, texts: string[], at = "2026-12-31T10:00:00.000Z"): void {
  transcript(id, texts);
  store.enqueue({
    session_id: id,
    transcript_path: join(root, `${id}.jsonl`),
    vault: join(root, "vault"),
    queued_at: at,
  });
}
const inbox = (): InboxEntry[] =>
  readdirSync(join(store.dir, "inbox"))
    .sort()
    .map((f) => JSON.parse(readFileSync(join(store.dir, "inbox", f), "utf-8")));
const waiting = () => store.readQueue().entries.length;
const texts = (n: number, from = 0) => Array.from({ length: n }, (_, i) => `message ${i + from}`);
/** Every byte the worker left on disk. */
const onDisk = () =>
  readdirSync(store.dir, { recursive: true, withFileTypes: true })
    .filter((f) => f.isFile())
    .map((f) => readFileSync(join(f.parentPath, f.name), "utf-8"))
    .join("\n");

describe("runCapture", () => {
  it("turns a session into one inbox file, with when each claim was said", async () => {
    queue("s1", ["We chose Postgres."]);
    const status = await run();
    expect(status?.sessions).toEqual([
      { session_id: "s1", outcome: "captured", claims: 1, redacted: 0 },
    ]);
    expect(inbox()).toHaveLength(1);
    expect(inbox()[0]).toMatchObject({ session_id: "s1", from_message: 0, to_message: 1 });
    expect(inbox()[0]?.claims[0]).toMatchObject({
      statement: "We chose Postgres for billing.",
      said_at: "2026-12-01T10:00:00",
    });
    expect(waiting()).toBe(0);
  });

  it("asks with the capture prompt, not distill's", async () => {
    queue("s1", ["hi"]);
    await run();
    expect([...systems]).toEqual([CAPTURE_SYSTEM]);
  });

  it("keeps a secret from the model and from disk", async () => {
    queue("s1", [`my key is ${KEY}`]);
    reply = () => ["We chose Postgres.", `The key is ${KEY}`];
    const status = await run();
    expect(sent.join()).not.toContain(KEY);
    expect(sent.join()).toContain("[REDACTED anthropic-key]");
    expect(onDisk()).not.toContain(KEY);
    expect(status?.sessions[0]).toMatchObject({ claims: 1, redacted: 1 });
    expect(status?.sessions[0]?.reason).toMatch(/1 claim\(s\) dropped/);
  });

  it("captures nothing when the screen fails", async () => {
    queue("s1", ["hello"]);
    const status = await run({ screen: () => err(new Error("boom")) });
    expect(sent).toHaveLength(0);
    expect(inbox()).toHaveLength(0);
    expect(status?.sessions[0]).toMatchObject({ outcome: "waiting" });
    expect(waiting()).toBe(1);
  });

  it("counts a call before making it, so a killed run cannot exceed the daily limit", async () => {
    queue("s1", texts(60));
    const saved: number[] = [];
    reply = () => {
      saved.push(JSON.parse(readFileSync(join(store.dir, "state.json"), "utf-8")).calls);
      return ["A part."];
    };
    await run();
    expect(saved).toEqual([1, 2]);
  });

  it("refuses a session whose vault holds the capture folder", async () => {
    transcript("s1", ["hi"]);
    const path = join(root, "s1.jsonl");
    store.enqueue({ session_id: "s1", transcript_path: path, vault: root, queued_at: day });
    expect((await run())?.sessions[0]).toMatchObject({ outcome: "waiting" });
    expect((await run())?.sessions[0]?.reason).toMatch(/inside the vault/);
    expect(sent).toHaveLength(0);
  });

  it("never records transcript text, even when the model's error quotes it", async () => {
    queue("s1", ["a very private sentence"]);
    reply = () => "error";
    await run();
    expect(onDisk()).not.toContain("private sentence");
  });

  it("sends only new messages when a session is resumed", async () => {
    queue("s1", texts(5));
    await run();
    queue("s1", texts(8), "2026-12-31T11:00:00.000Z");
    await run();
    expect(sent[1]).not.toContain("message 4\n");
    expect(sent[1]).toContain("message 5");
    expect(sent[1]).toContain("message 7");
    expect(inbox().map((e) => [e.from_message, e.to_message])).toEqual(
      expect.arrayContaining([
        [0, 5],
        [5, 8],
      ]),
    );
  });

  it("makes no call when nothing is new", async () => {
    queue("s1", texts(3));
    await run();
    queue("s1", texts(3), "2026-12-31T11:00:00.000Z");
    expect((await run())?.sessions[0]).toMatchObject({ outcome: "captured", claims: 0 });
    expect(sent).toHaveLength(1);
  });

  it("stops at the daily limit and finishes the session the next day", async () => {
    maxLlmCalls = 2;
    queue("s1", texts(90)); // three parts of 30
    const first = await run();
    expect(first?.sessions[0]).toMatchObject({ outcome: "waiting", claims: 2 });
    expect(first?.sessions[0]?.reason).toMatch(/daily/);
    await run();
    expect(sent).toHaveLength(2);
    day = "2027-01-01";
    expect((await run())?.sessions[0]).toMatchObject({ outcome: "captured", claims: 1 });
    expect(sent).toHaveLength(3);
    expect(waiting()).toBe(0);
  });

  it("keeps finished parts when a later one fails, and retries only that one", async () => {
    queue("s1", texts(60));
    reply = (u) => (u.includes("message 30") ? "error" : ["First part."]);
    expect((await run())?.sessions[0]).toMatchObject({ outcome: "waiting", claims: 1 });
    reply = () => ["Second part."];
    await run();
    expect(sent[2]).not.toContain("message 29\n");
    expect(
      inbox()
        .flatMap((e) => e.claims.map((c) => c.statement))
        .sort(),
    ).toEqual(["First part.", "Second part."]);
  });

  it("skips a part only after it fails on three different days, and says so", async () => {
    queue("s1", texts(60));
    reply = (u) => (u.includes("message 0\n") ? "garbled" : ["Second part."]);
    for (const d of ["2026-12-29", "2026-12-29", "2026-12-30"]) {
      day = d;
      expect((await run())?.sessions[0]?.outcome).toBe("waiting");
    }
    day = "2026-12-31";
    const last = await run();
    expect(last?.sessions[0]).toMatchObject({ outcome: "failed", claims: 1 });
    expect(last?.sessions[0]?.reason).toMatch(/1 part\(s\) skipped/);
    expect(waiting()).toBe(0);
    await run(); // the record outlives the next run's status
    const state = JSON.parse(readFileSync(join(store.dir, "state.json"), "utf-8"));
    expect(Object.values(state.sessions)).toMatchObject([{ messages: 60, skipped: [[0, 30]] }]);
  });

  it("never skips messages because the model was down, however many days", async () => {
    queue("s1", texts(60));
    reply = () => "error";
    for (const d of ["2026-12-27", "2026-12-28", "2026-12-29", "2026-12-30"]) {
      day = d;
      expect((await run())?.sessions[0]?.outcome).toBe("waiting");
    }
    day = "2026-12-31";
    reply = () => ["A part."];
    expect((await run())?.sessions[0]).toMatchObject({ outcome: "captured", claims: 2 });
    expect(inbox()[0]).toMatchObject({ from_message: 0, to_message: 60 });
  });

  it("stops calling a model that fails two sessions in a row, and loses none", async () => {
    for (const id of ["a", "b", "c", "d"])
      queue(id, ["hi"], `2026-12-31T10:00:0${"abcd".indexOf(id)}.000Z`);
    reply = () => "error";
    const status = await run();
    expect(sent).toHaveLength(2);
    expect(status?.sessions.map((s) => s.outcome)).toEqual(Array(4).fill("waiting"));
    expect(waiting()).toBe(4);
  });

  it("leaves sessions queued when no model is set up", async () => {
    queue("s1", ["hi"]);
    const status = await run({ resolveClient: () => err(new Error("distill not configured")) });
    expect(status?.sessions[0]).toMatchObject({
      outcome: "waiting",
      reason: "distill not configured",
    });
    expect(waiting()).toBe(1);
  });

  it("drops a session whose transcript is gone, and reports it", async () => {
    queue("s1", ["hi"]);
    rmSync(join(root, "s1.jsonl"));
    expect((await run())?.sessions[0]).toMatchObject({ outcome: "failed" });
    expect(waiting()).toBe(0);
  });

  it("rewrites the same inbox file when a run died before saving progress", async () => {
    queue("s1", ["hi"]);
    await run();
    rmSync(join(store.dir, "state.json"));
    queue("s1", ["hi"]);
    await run();
    expect(inbox()).toHaveLength(1);
  });

  it("sizes parts to the input cap so no message is lost", async () => {
    inCallInputCap = 200;
    queue("s1", texts(20));
    expect((await run())?.sessions[0]).not.toHaveProperty("reason");
    for (const t of texts(20)) expect(sent.filter((u) => u.match(`${t}(\\n|$)`))).toHaveLength(1);
    expect(inbox()[0]).toMatchObject({ from_message: 0, to_message: 20 });
  });

  it("reports a part that was too long to read whole", async () => {
    inCallInputCap = 50;
    queue("s1", ["x".repeat(200)]);
    expect((await run())?.sessions[0]?.reason).toMatch(/too long/);
  });

  it("reads a part again when saving its claims failed", async () => {
    queue("s1", texts(3));
    const inboxDir = join(store.dir, "inbox");
    rmSync(inboxDir, { recursive: true });
    writeFileSync(inboxDir, "not a folder");
    expect((await run())?.sessions[0]).toMatchObject({ outcome: "waiting", claims: 0 });
    rmSync(inboxDir);
    mkdirSync(inboxDir);
    expect((await run())?.sessions[0]).toMatchObject({ outcome: "captured", claims: 1 });
    expect(inbox()[0]).toMatchObject({ from_message: 0, to_message: 3 });
  });

  it("reads the session again when a later part throws", async () => {
    queue("s1", texts(60));
    reply = (u) => {
      if (u.includes("message 30")) throw new Error("boom");
      return ["First part."];
    };
    expect((await run())?.sessions[0]).toMatchObject({ outcome: "waiting", claims: 0 });
    reply = () => ["A part."];
    await run();
    expect(inbox()[0]).toMatchObject({ from_message: 0, to_message: 60 });
  });

  it("makes no call and saves nothing if the lock is lost before the first one", async () => {
    queue("s1", ["hi"]);
    const screen = (text: string) => {
      writeFileSync(join(store.dir, "worker.lock"), "1 other");
      return ok({ text, found: {} });
    };
    expect(await run({ screen })).toBeNull();
    expect(sent).toHaveLength(0);
    expect(readdirSync(store.dir)).not.toContain("state.json");
  });

  it.each(["answers", "throws"])(
    "saves nothing once it lost the lock and the model %s",
    async (how) => {
      queue("s1", texts(3));
      const state = () => readFileSync(join(store.dir, "state.json"), "utf-8");
      let saved = "";
      reply = () => {
        saved = state();
        writeFileSync(join(store.dir, "worker.lock"), "1 other");
        if (how === "throws") throw new Error("boom");
        return ["A part."];
      };
      expect(await run()).toBeNull();
      expect(sent).toHaveLength(1);
      expect(inbox()).toHaveLength(0);
      expect(state()).toBe(saved);
      expect(waiting()).toBe(1);
    },
  );

  it("starts the three days again when the failing part has grown", async () => {
    reply = () => "garbled";
    for (const [d, n] of [
      ["2026-12-28", 5],
      ["2026-12-29", 5],
      ["2026-12-30", 30],
    ] as const) {
      day = d;
      queue("s1", texts(n));
      expect((await run())?.sessions[0]?.outcome).toBe("waiting");
    }
    day = "2026-12-31";
    expect((await run())?.sessions[0]?.outcome).toBe("waiting");
    day = "2027-01-01";
    expect((await run())?.sessions[0]?.outcome).toBe("failed");
  });

  it("says so when a part held more claims than the limit allows", async () => {
    queue("s1", ["hi"]);
    reply = () => Array.from({ length: 60 }, (_, i) => `Claim ${i}.`);
    const session = (await run())?.sessions[0];
    expect(session).toMatchObject({ outcome: "captured", claims: 50 });
    expect(session?.reason).toMatch(/claim limit/);
  });

  it("does nothing while another worker runs", async () => {
    queue("s1", ["hi"]);
    store.lock();
    expect(await run()).toBeNull();
    expect(sent).toHaveLength(0);
  });
});
