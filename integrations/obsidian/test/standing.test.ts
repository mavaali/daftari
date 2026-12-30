import { existsSync } from "node:fs";
import { expect, it } from "vitest";
import { connect } from "../src/client.js";
import {
  describeSubmission,
  inputStatus,
  resultCautions,
  sourcePath,
  standing,
} from "../src/standing.js";
import { atlasDemo } from "./atlas.js";
import { company } from "./company.js";

it("serves the Atlas demo with isolated accounts and removes its temporary vault on exit", async () => {
  const server = await atlasDemo();
  const signal = new AbortController().signal;
  try {
    const path = "policy/returns.md";
    await expect(connect(server.url, "reader", signal)).rejects.toThrow(/token/i);
    const sam = await connect(server.url, server.keys.READER, signal);
    const doc = await sam.read(path);
    expect(standing(doc).kind).toBe("challenged");
    expect(standing(doc).challenge?.statement).toMatch(/14 days/);
    expect(doc.content).toContain("30 days");
    expect(doc.ratified?.dissent[0].principal).toBe("human:li");
    expect((await sam.search("Atlas")).map((r) => r.path)).not.toContain("finance/forecast.md");
    const dev = await connect(server.url, server.keys.FIELD, signal);
    const draft = {
      stance: "qualify",
      confidence: "medium",
      provenance: "inferred",
      statement: "Please check the order date.",
      sources: [],
    } as const;
    const result = await dev.preview(await dev.read(path), draft).submit();
    expect(result).toMatchObject({ action: "staged", principal: "human:dev" });
    expect((await sam.read(path)).version).toBe(doc.version);
  } finally {
    await server.close();
  }
  expect(existsSync(server.root)).toBe(false);
});

it("keeps a ratified policy, dissent at the decision and a renewed dispute distinct", async () => {
  const team = await atlasDemo();
  try {
    const { before, contested, decided, challenged } = team;
    expect(before.status).toBe("canonical");
    expect(standing(before).kind).toBe("unratified");
    expect(standing(contested).kind).toBe("contested");
    expect(standing(decided).kind).toBe("ratified");
    expect(decided.ratified?.ratified_by).toBe("human:jo");
    expect(decided.ratified?.dissent.map((p) => p.principal)).toEqual(["human:li"]);
    expect(decided.tensionCount).toBe(0);
    expect(standing(decided).challenge).toBeUndefined();

    expect(standing(challenged).kind).toBe("challenged");
    expect(challenged.ratified?.confidence).toBe("high");
    expect(challenged.ratified?.dissent[0].statement).toBe(
      "Only the pilot included the longer return window.",
    );
    expect(challenged.positions.map((p) => p.statement)).toContain(
      "Operations confirms 14 days for all orders after the pilot.",
    );
    expect(challenged.positions).toHaveLength(2);
    expect(standing(challenged).challenge?.statement).toBe(
      "Operations confirms 14 days for all orders after the pilot.",
    );
    if (!challenged.ratified) throw new Error("Expected a ratified position");
    const missingLog = {
      ...challenged,
      tensions: [],
      tensionCount: 0,
      ratified: { ...challenged.ratified, open_tension_ids: [] },
    };
    expect(standing(missingLog).challenge?.principal).toBe("human:li");
    expect(standing(missingLog).kind).toBe("ratified");
  } finally {
    await team.close();
  }
});

it("gives priority to retirement and never equates missing validity with permanent applicability", async () => {
  const team = await company();
  try {
    const session = await connect(team.url, "reader", new AbortController().signal);
    const doc = await session.read("policy/returns.md");
    expect(standing(doc).validity).toMatch(/unspecified/i);
    expect(standing({ ...doc, retired: true, contested: true }).kind).toBe("retired");
    const terms = await session.read("policy/terms.md");
    expect(standing(terms).validity).toMatch(/expired/i);
    expect(standing(terms).validity).toContain("2025-04-01");
  } finally {
    await team.close();
  }
});

it("never treats a conflicting proposal or a failed tension log as a clean commit", () => {
  const base = {
    principal: "human:test",
    committed: false,
    contested: false,
    commit: null,
    partial: false,
    stagedId: undefined,
    expires: undefined,
    replaced: false,
    conflicts: false,
  };
  const staged = describeSubmission({
    ...base,
    action: "staged",
    stagedId: "sa-1",
    conflicts: true,
  });
  expect(staged).toMatch(/sa-1.*conflict/i);
  expect(staged).toMatch(/pending/i);
  expect(describeSubmission({ ...base, action: "assert", partial: true })).toMatch(
    /tension.*failed/i,
  );
  expect(describeSubmission({ ...base, action: "assert" })).toMatch(/no git commit/i);
});

it("surfaces an objection even when the server has no opposing pair to mark contested", async () => {
  const team = await company();
  try {
    const session = await connect(team.url, "ops", new AbortController().signal);
    const path = "policy/returns.md";
    await session
      .preview(await session.read(path), {
        stance: "dispute",
        confidence: "high",
        provenance: "direct",
        statement: "The pilot expired.",
        sources: ["policy/terms.md"],
      })
      .submit();
    const view = await session.read(path);
    expect(view.contested).toBe(false);
    expect(view.tensionCount).toBe(0);
    expect(standing(view).objections).toEqual(["human:li"]);
    const hit = (await session.search("Atlas")).find((h) => h.path === path);
    if (!hit) throw new Error("Expected a visible search result");
    expect(resultCautions(hit, view)).toContain("Disputed");
    expect(resultCautions(hit, { ...view, contested: true })).toContain("Contested");
  } finally {
    await team.close();
  }
});

it("distinguishes activity from verification after a qualification changes the update clock", async () => {
  const team = await company();
  try {
    const session = await connect(team.url, "ops", new AbortController().signal);
    const original = await session.read("policy/terms.md");
    expect(original.decay?.level).toBe("warn");
    await session
      .preview(original, {
        stance: "qualify",
        confidence: "low",
        provenance: "inferred",
        statement: "I have not checked the extension.",
        sources: [],
      })
      .submit();
    const view = await session.read(original.path);
    expect(view.content).toBe(original.content);
    expect(view.validity?.state).toBe("expired");
    expect(view.updated).not.toEqual(original.updated);
    expect(view.decay).toBeNull();
    expect(standing(view).age).toMatch(/activity.*verification/i);
    const hit = (await session.search("Atlas")).find((h) => h.path === view.path);
    if (!hit) throw new Error("Expected a visible search result");
    expect(resultCautions(hit, view)).toContain("Expired");
  } finally {
    await team.close();
  }
});

it("distinguishes a compile-time baseline from the revision someone actually read", () => {
  const result = inputStatus({ staleness: "current", reason: "unchanged since baseline" });
  expect(result).toMatch(/unchanged since.*saved/i);
  expect(result).toMatch(/read.*unconfirmed/i);
  const observed = inputStatus({
    staleness: "current",
    reason: "unchanged since baseline",
    read_version: "1234567890abcdef",
  });
  expect(observed).toContain("1234567890ab");
  expect(observed).not.toContain("unconfirmed");
  expect(resultCautions({ pendingUncheckedUpstream: "some" } as never)).toContain("Check sources");
  expect(inputStatus({ staleness: "pending-broken", reason: "new terms" })).toContain("new terms");
});

it("only navigates to vault documents via the server, never to external embeds", () => {
  expect(sourcePath("vault:policy/terms")).toBe("policy/terms.md");
  expect(sourcePath("policy/terms.md")).toBe("policy/terms.md");
  for (const reference of [
    "https://data.example/test.md",
    "repo:src/file.md",
    "distill:item",
    "../terms.md",
    "/tmp/file.md",
    "plain text",
  ]) {
    expect(sourcePath(reference)).toBeNull();
  }
});
