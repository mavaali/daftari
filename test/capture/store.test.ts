import {
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  statSync,
  utimesSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { type CaptureStore, openCaptureStore, type QueueEntry } from "../../src/capture/store.js";

let root: string;
let dir: string;
let store: CaptureStore;
beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), "capture-store-"));
  dir = join(root, "capture");
  store = openCaptureStore(dir);
});
afterEach(() => rmSync(root, { recursive: true, force: true }));

const entry = (over: Partial<QueueEntry> = {}): QueueEntry => ({
  session_id: "s1",
  transcript_path: "/t/s1.jsonl",
  vault: "/v",
  queued_at: "2026-12-31T10:00:00.000Z",
  ...over,
});

describe("CaptureStore", () => {
  it("keeps separate sessions apart and lists the oldest first", () => {
    store.enqueue(entry({ session_id: "late", queued_at: "2026-12-31T11:00:00.000Z" }));
    store.enqueue(entry({ session_id: "early" }));
    expect(store.readQueue().entries.map((e) => e.session_id)).toEqual(["early", "late"]);
  });

  it("queues the same session once", () => {
    store.enqueue(entry());
    store.enqueue(entry({ queued_at: "2026-12-31T12:00:00.000Z" }));
    expect(store.readQueue().entries).toHaveLength(1);
  });

  it("moves an unreadable or incomplete file aside and returns the rest", () => {
    store.enqueue(entry());
    writeFileSync(join(dir, "queue", "bad.json"), '{"session_id":');
    writeFileSync(join(dir, "queue", "partial.json"), '{"session_id":"x"}');
    const q = store.readQueue();
    expect(q.entries).toHaveLength(1);
    expect(q.rejected).toBe(2);
    expect(readdirSync(join(dir, "rejected")).sort()).toEqual(["bad.json", "partial.json"]);
  });

  it("cannot be made to write outside its folder by a session id", () => {
    store.enqueue(entry({ session_id: "../../escape" }));
    expect(readdirSync(root)).toEqual(["capture"]);
    expect(readdirSync(join(dir, "queue"))).toHaveLength(1);
  });

  it("keeps an entry that was queued again while the old one was processed", () => {
    store.enqueue(entry({ queued_at: "2026-12-31T12:00:00.000Z" }));
    store.dequeue(entry());
    expect(store.readQueue().entries).toHaveLength(1);
    store.dequeue(entry({ queued_at: "2026-12-31T12:00:00.000Z" }));
    expect(store.readQueue().entries).toHaveLength(0);
  });

  it("refuses to guess when the state file is damaged", () => {
    writeFileSync(join(dir, "state.json"), "{");
    expect(() => store.readState("2026-12-31")).toThrow(/unreadable/);
  });

  it("resets the call count on a new day and keeps session progress", () => {
    const sessions = { a: { messages: 4, failed_days: [] } };
    store.writeState({ sessions, day: "2026-12-30", calls: 9 });
    expect(store.readState("2026-12-30").calls).toBe(9);
    expect(store.readState("2026-12-31")).toEqual({ sessions, day: "2026-12-31", calls: 0 });
  });

  it("lets one worker in at a time", () => {
    const lock = store.lock();
    expect(lock).not.toBeNull();
    expect(store.lock()).toBeNull();
    lock?.release();
    expect(store.lock()).not.toBeNull();
  });

  it("takes over a lock left by a dead process, or one over two hours old", () => {
    const path = join(dir, "worker.lock");
    writeFileSync(path, "2147483646 dead");
    expect(store.lock()).not.toBeNull();
    writeFileSync(path, `${process.pid} old`);
    const old = new Date(Date.now() - 3 * 60 * 60 * 1000);
    utimesSync(path, old, old);
    expect(store.lock()).not.toBeNull();
  });

  it("keeps a lock its worker renews, however long the run", () => {
    const path = join(dir, "worker.lock");
    const lock = store.lock();
    const old = new Date(Date.now() - 3 * 60 * 60 * 1000);
    utimesSync(path, old, old);
    expect(lock?.renew()).toBe(true);
    expect(store.lock()).toBeNull();
    writeFileSync(path, "1 other");
    expect(lock?.renew()).toBe(false);
    rmSync(path);
    expect(lock?.renew()).toBe(false);
    mkdirSync(path); // present but unreadable
    expect(lock?.renew()).toBe(false);
  });

  it("does not release a lock another worker has since taken", () => {
    const lock = store.lock();
    writeFileSync(join(dir, "worker.lock"), "1 other");
    lock?.release();
    expect(readFileSync(join(dir, "worker.lock"), "utf-8")).toBe("1 other");
  });

  it.skipIf(process.platform === "win32")("is readable by the owner only", () => {
    store.enqueue(entry());
    const [file] = readdirSync(join(dir, "queue"));
    expect(statSync(dir).mode & 0o777).toBe(0o700);
    expect(statSync(join(dir, "queue", file as string)).mode & 0o777).toBe(0o600);
  });
});
