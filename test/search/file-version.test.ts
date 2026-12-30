import { mkdtempSync, renameSync, rmSync, unlinkSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { err } from "../../src/frontmatter/types.js";
import { readSnapshot, stampMatches, UNREADABLE_PREFIX } from "../../src/search/file-version.js";
import * as storage from "../../src/storage/local.js";

describe("file versions", () => {
  let root: string;
  beforeEach(() => {
    root = mkdtempSync(join(tmpdir(), "daftari-file-version-"));
    writeFileSync(join(root, "a.md"), "unchanged");
  });
  afterEach(() => {
    vi.restoreAllMocks();
    rmSync(root, { recursive: true, force: true });
  });

  it("detects a concurrent replacement even if it preserves bytes and mtime", async () => {
    const original = join(root, "a.md");
    const other = join(root, "save.tmp");
    const time = new Date(1700000000000);
    writeFileSync(other, "unchanged");
    for (const path of [original, other]) utimesSync(path, time, time);
    const first = await readSnapshot(root, "a.md");
    const read = storage.readFile;
    vi.spyOn(storage, "readFile").mockImplementationOnce(async (path) => {
      const file = await read(path);
      renameSync(other, original);
      return file;
    });
    expect(await readSnapshot(root, "a.md")).toMatchObject({ kind: "unstable", version: null });
    const next = await readSnapshot(root, "a.md");
    expect(first.kind).toBe("read");
    expect(next.kind).toBe("read");
    if (first.kind !== "read" || next.kind !== "read") return;
    expect(await stampMatches(root, "a.md", first.stamp)).toBe(false);
    expect(await stampMatches(root, "a.md", next.stamp)).toBe(true);
    expect(next.version).not.toBe(first.version);
  });

  it("distinguishes a failed read from deletion and retries when access returns", async () => {
    vi.spyOn(storage, "readFile").mockResolvedValueOnce(err(new Error("unreadable")));
    const failure = await readSnapshot(root, "a.md");
    expect(failure.kind).toBe("failed");
    expect(failure.version?.startsWith(UNREADABLE_PREFIX)).toBe(true);
    const readable = await readSnapshot(root, "a.md");
    expect(readable).toMatchObject({ kind: "read", text: "unchanged" });
    expect(readable.version).not.toBe(failure.version);
    unlinkSync(join(root, "a.md"));
    if (readable.kind !== "read") return;
    expect(await stampMatches(root, "a.md", readable.stamp)).toBe(false);
    expect(await readSnapshot(root, "a.md")).toMatchObject({ kind: "missing", version: null });
  });
});
