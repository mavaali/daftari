import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { DAFTARI_VERSION } from "../../../src/version.js";
import { connect, endpoint } from "../src/client.js";
import { describeSubmission } from "../src/standing.js";
import { company } from "./company.js";

const claim = "policy/returns.md";
const position = {
  stance: "dispute",
  confidence: "high",
  provenance: "direct",
  statement: "The pilot ended in April.",
  sources: ["policy/terms.md"],
} as const;

describe("Obsidian against a real Daftari HTTP listener", () => {
  let server: Awaited<ReturnType<typeof company>>;
  afterEach(async () => {
    await server?.close();
  });
  const client = (key: string, signal = new AbortController().signal) =>
    connect(server.url, key, signal);
  const file = () => readFileSync(join(server.root, claim), "utf8");

  it("keeps results separate by account and reads evidence, validity and decay independently", async () => {
    server = await company();
    const reader = await client("reader");
    const reviewer = await client("reviewer");
    expect((await reader.search("Atlas")).map((h) => h.path).sort()).toEqual([
      claim,
      "policy/terms.md",
    ]);
    expect((await reviewer.search("Atlas")).map((h) => h.path)).toContain("finance/forecast.md");
    const doc = await reader.read(claim);
    expect(doc.sources).toEqual(["policy/terms.md"]);
    expect(doc.content).toContain("30 days");
    expect(doc.validity).toBeNull();
    // 3.19 introduced one-hop source warnings. Older servers still return
    // expiry on a direct read, never a positive assurance about citations.
    const legacy = /^3\.(17|18)\./.test(DAFTARI_VERSION);
    expect(doc.supportsGrounding).toBe(!legacy);
    expect(doc.risks.some((r) => r.source === "policy/terms.md")).toBe(!legacy);
    const terms = await reader.read("policy/terms.md");
    expect(terms.validity?.state).toBe("expired");
    expect(terms.decay?.level).toBe("warn");
  });

  it("only submits after preview, uses the authenticated principal, and never submits the same preview twice", async () => {
    server = await company();
    const sales = await client("sales");
    const before = file();
    const preview = sales.preview(await sales.read(claim), {
      ...position,
      stance: "assert",
      statement: "Signed addendum.",
    });
    expect(file()).toBe(before);
    const [first, second] = await Promise.allSettled([preview.submit(), preview.submit()]);
    expect(first).toMatchObject({
      status: "fulfilled",
      value: { action: "assert", principal: "human:asha", committed: false },
    });
    expect(second.status).toBe("rejected");
    const ops = await client("ops");
    const result = await ops.preview(await ops.read(claim), position).submit();
    expect(result).toMatchObject({ action: "assert", principal: "human:li", contested: true });
    const contested = await sales.read(claim);
    expect(contested.positions.map((p) => p.principal).sort()).toEqual(["human:asha", "human:li"]);
    expect(contested.contested).toBe(true);
    expect(contested.tensions.length).toBeGreaterThan(0);
    expect(contested.ratified).toBeNull();
    expect(contested.confidence).toBe("low");
    expect(contested.content).toContain("30 days");
  });

  it("distinguishes a proposal from a write, and refuses read-only writes without showing raw server errors", async () => {
    server = await company();
    const before = file();
    const field = await client("field");
    const staged = await field.preview(await field.read(claim), position).submit();
    expect(staged).toMatchObject({
      action: "staged",
      principal: "human:dev",
      stagedId: expect.any(String),
    });
    const reader = await client("reader");
    await expect(reader.preview(await reader.read(claim), position).submit()).rejects.toThrow(
      /permission/i,
    );
    expect(file()).toBe(before);
  });

  it("reports a shadow assertion as a simulation and leaves the claim untouched", async () => {
    server = await company();
    const config = join(server.root, ".daftari/config.yaml");
    writeFileSync(config, `${readFileSync(config, "utf8")}\nshadow_mode: true\n`);
    const sales = await client("sales");
    const before = file();
    const outcome = await sales.preview(await sales.read(claim), position).submit();
    expect(file()).toBe(before);
    expect(describeSubmission(outcome)).toMatch(/shadow.*not saved/i);
  });

  it("stops a stale preview after another team member contributes", async () => {
    server = await company();
    const ops = await client("ops");
    const sales = await client("sales");
    const stale = ops.preview(await ops.read(claim), position);
    await sales.preview(await sales.read(claim), { ...position, stance: "qualify" }).submit();
    await expect(stale.submit()).rejects.toThrow(/changed/i);
    expect((await sales.read(claim)).positions.map((p) => p.principal)).toEqual(["human:asha"]);
  });

  it("supports core-only deployments and cancels future requests on disconnect", async () => {
    server = await company("core");
    const controller = new AbortController();
    const core = await client("ops", controller.signal);
    expect(core.canAssert).toBe(false);
    const doc = await core.read(claim);
    expect(() => core.preview(doc, position)).toThrow();
    controller.abort();
    await expect(core.search("Atlas")).rejects.toThrow(/disconnected/i);
  });

  it("requires an individual credential and never includes it in a failed connection message", async () => {
    server = await company();
    await expect(client("")).rejects.toThrow(/token/i);
    await expect(client("example-unknown")).rejects.toThrow(/token/i);
    await expect(client("example-unknown")).rejects.not.toThrow(/example-unknown/);
  });

  it("correlates the document review with the position without attaching unrelated search hits", async () => {
    server = await company("full", true);
    const ops = await client("ops");
    await ops.search("Atlas");
    await ops.read("policy/terms.md");
    const reviewed = await ops.read(claim);
    const one = ops.preview(reviewed, { ...position, sources: [] });
    await one.submit();
    const reread = await ops.read(claim);
    expect(reread.upstream).toBeNull();
    expect(reread.positions[0].principal).toBe("human:li");
    const journal = (name: string) =>
      readFileSync(join(server.root, ".daftari", name), "utf8")
        .trim()
        .split("\n")
        .map((line) => JSON.parse(line));
    const writes = journal("curation-log.jsonl").filter((e) => e.tool === "vault_assert");
    const reads = journal("read-log.jsonl").filter((e) => e.run_id === writes[0].run_id);
    expect(writes[0].run_id).toBeTruthy();
    expect(reads.map((r) => r.file)).toEqual([claim, claim]);
  });

  it("requires a fresh read under the submitting account after reconnect", async () => {
    server = await company();
    const sales = await client("sales");
    const ops = await client("ops");
    const prior = await sales.read(claim);
    expect(() => ops.preview(prior, position)).toThrow(/review/i);
  });

  it("stops a submission if the revision of a cited source changed after the person opened it", async () => {
    server = await company();
    const ops = await client("ops");
    const path = "policy/terms.md";
    const terms = await ops.read(path);
    const doc = await ops.read(claim);
    const before = file();
    // Same expiry and risk classification, different wording.
    const evidence = join(server.root, path);
    writeFileSync(
      evidence,
      readFileSync(evidence, "utf8").replace("April 1", "April 1 with exceptions"),
    );
    const preview = ops.preview(doc, {
      ...position,
      sources: ["vault:policy/terms", "email from Jo"],
    });
    expect(preview.references).toEqual([
      { label: "vault:policy/terms", version: terms.version },
      { label: "email from Jo", version: null },
    ]);
    await expect(preview.submit()).rejects.toThrow(/source.*changed/i);
    expect(file()).toEqual(before);
    await ops.read(path);
    const revised = ops.preview(await ops.read(claim), position);
    await expect(revised.submit()).resolves.toMatchObject({ principal: "human:li" });
  });

  it("never replaces a reviewed citation with a response the employee navigated away from", async () => {
    server = await company();
    const ops = await client("ops");
    const source = "policy/terms.md";
    const seen = await ops.read(source);
    const path = join(server.root, source);
    writeFileSync(path, readFileSync(path, "utf8").replace("April 1", "April 15"));
    let current = true;
    const pending = ops.read(source, () => current);
    current = false;
    await expect(pending).rejects.toThrow(/cancelled/i);
    const preview = ops.preview(await ops.read(claim), position);
    expect(preview.references).toEqual([{ label: source, version: seen.version }]);
    await expect(preview.submit()).rejects.toThrow(/source.*changed/i);
    expect((await ops.read(claim)).positions).toHaveLength(0);
  });

  it("leaves an unopened reference as text, even if it looks like a vault path", async () => {
    server = await company();
    const sales = await client("sales");
    const doc = await sales.read(claim);
    const preview = sales.preview(doc, { ...position, sources: ["policy/pending.md"] });
    expect(preview.references).toEqual([{ label: "policy/pending.md", version: null }]);
    await preview.submit();
    const reads = readFileSync(join(server.root, ".daftari", "read-log.jsonl"), "utf8");
    expect(reads).not.toContain("policy/pending.md");
  });

  it("keeps how a position was reached and when it applies separate from its confidence and recording date", async () => {
    server = await company();
    const ops = await client("ops");
    const doc = await ops.read(claim);
    expect(() => ops.preview(doc, { ...position, provenance: "" as never })).toThrow(/basis/i);
    expect(() => ops.preview(doc, { ...position, validFrom: "2026-02-30" })).toThrow(/date/i);
    const evidence = { ...position, provenance: "inferred", validFrom: "2025-04-01" } as const;
    const review = ops.preview(doc, evidence);
    expect(review.args).toMatchObject({
      confidence: "high",
      provenance: "inferred",
      valid_from: "2025-04-01",
    });
    await review.submit();
    const saved = await ops.read(claim);
    expect(saved.positions[0]).toMatchObject({
      principal: "human:li",
      confidence: "high",
      provenance: "inferred",
      valid_from: "2025-04-01",
    });
    expect(saved.validity).toBeNull();
  });
});

it("only accepts an explicit MCP endpoint, with HTTPS outside loopback", () => {
  expect(endpoint(" https://brain.example.com/team/mcp ")).toBe(
    "https://brain.example.com/team/mcp",
  );
  expect(endpoint("http://[::1]:8787/mcp")).toBe("http://[::1]:8787/mcp");
  for (const target of [
    "http://team.example/mcp",
    "https://example.com/",
    "file:///mcp",
    "https://user@example.com/mcp",
    "https://example.com/mcp?api=key",
    "https://example.com/mcp#token",
  ]) {
    expect(() => endpoint(target)).toThrow();
  }
});
