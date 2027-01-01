import {
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { runCaptureCli } from "../../src/capture/cli.js";

let root: string;
let dir: string;
let vault: string;
let session: string;
let out: string;
let errors: string;

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), "capture-cli-"));
  dir = join(root, "capture");
  vault = join(root, "vault");
  session = join(root, "abc-123.jsonl");
  mkdirSync(vault);
  writeFileSync(session, "");
  out = "";
  errors = "";
  vi.stubEnv("DAFTARI_CAPTURE_DIR", undefined);
  vi.spyOn(process.stdout, "write").mockImplementation((s) => {
    out += s;
    return true;
  });
  vi.spyOn(process.stderr, "write").mockImplementation((s) => {
    errors += s;
    return true;
  });
});
afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
  rmSync(root, { recursive: true, force: true });
});

const queued = () =>
  readdirSync(join(dir, "queue")).map((f) =>
    JSON.parse(readFileSync(join(dir, "queue", f), "utf-8")),
  );

describe("daftari capture", () => {
  it.each([
    [[], /expected 'add' or 'run'/],
    [["list"], /expected 'add' or 'run'/],
    [["run"], /DAFTARI_CAPTURE_DIR/],
    [["run", "x", "--dir", "d"], /too many arguments/],
    [["add", "--dir", "d"], /needs a session file and --vault/],
    [["run", "--nope"], /nope/],
  ])("rejects %j", async (argv, message) => {
    expect(await runCaptureCli(argv as string[])).toBe(2);
    expect(errors).toMatch(message as RegExp);
  });

  it("rejects a session file or vault that does not exist, and queues nothing", async () => {
    const missing = join(root, "missing");
    expect(await runCaptureCli(["add", missing, "--vault", vault, "--dir", dir])).toBe(2);
    expect(await runCaptureCli(["add", session, "--vault", missing, "--dir", dir])).toBe(2);
    expect(readdirSync(root)).not.toContain("capture");
  });

  it("refuses a capture folder that is the vault or inside it, and creates nothing", async () => {
    const link = join(root, "link");
    symlinkSync(vault, link);
    for (const inside of [vault, join(vault, "a", "b"), join(link, "a")]) {
      expect(await runCaptureCli(["add", session, "--vault", vault, "--dir", inside])).toBe(2);
    }
    expect(errors).toMatch(/inside a vault/);
    expect(readdirSync(vault)).toEqual([]);
  });

  it.each(["config.yaml", "index.db"])("refuses any vault (%s), and leaves it alone", async (f) => {
    const other = join(root, "other");
    mkdirSync(join(other, ".daftari"), { recursive: true });
    writeFileSync(join(other, ".daftari", f), "");
    for (const dir of [other, join(other, "a", "b")]) {
      expect(await runCaptureCli(["run", "--dir", dir])).toBe(2);
      expect(await runCaptureCli(["add", session, "--vault", vault, "--dir", dir])).toBe(2);
    }
    expect(readdirSync(other)).toEqual([".daftari"]);
  });

  it("accepts a folder under a .daftari that is not a vault, as in the home folder", async () => {
    mkdirSync(join(root, ".daftari"));
    expect(await runCaptureCli(["run", "--dir", dir])).toBe(0);
  });

  it("refuses a capture folder whose real location cannot be worked out", async () => {
    const argv = ["add", session, "--vault", vault, "--dir", join(session, "x")];
    expect(await runCaptureCli(argv)).toBe(2);
  });

  it("accepts a folder beside the vault whose name starts the same", async () => {
    const argv = ["add", session, "--vault", vault, "--dir", `${vault}-capture`];
    expect(await runCaptureCli(argv)).toBe(0);
  });

  it("queues a session under the id in its file name", async () => {
    vi.stubEnv("DAFTARI_CAPTURE_DIR", dir);
    expect(await runCaptureCli(["add", session, "--vault", vault])).toBe(0);
    expect(queued()).toMatchObject([{ session_id: "abc-123" }]);
  });

  it("reports a capture folder it cannot use", async () => {
    const argv = ["add", session, "--vault", vault, "--dir", session];
    expect(await runCaptureCli(argv)).toBe(1);
    expect(errors).toMatch(/daftari capture: /);
  });

  it("exits 0 with nothing queued and 1 while a session waits", async () => {
    expect(await runCaptureCli(["run", "--dir", dir])).toBe(0);
    expect(out).toMatch(/nothing to capture/);
    await runCaptureCli(["add", session, "--vault", vault, "--dir", dir]);
    expect(await runCaptureCli(["run", "--dir", dir])).toBe(1); // no model set up
    expect(out).toMatch(/abc-123: waiting, 0 claim/);
    expect(queued()).toHaveLength(1);
  });
});
