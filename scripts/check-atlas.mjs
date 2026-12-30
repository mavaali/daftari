// Run with node --import tsx scripts/check-atlas.mjs. The demo supplies its
// own temporary vault, synthetic identities and loopback server.
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { connect } from "../integrations/obsidian/src/client.ts";
import { bases, stances } from "../integrations/obsidian/src/standing.ts";
import { atlasDemo } from "../integrations/obsidian/test/atlas.ts";

const guide = readFileSync(new URL("../docs/team-decision.md", import.meta.url), "utf8").replaceAll("\r\n", "\n");
function firstQuote(text) {
  const quote = text.match(/^> (.*(?:\n> .*)*)$/m);
  assert(quote, "Expected a blockquote in the Atlas guide");
  return quote[1].replaceAll("\n> ", " ");
}

const proposal = guide.split("## Propose a qualification")[1]?.split("\n## ")[0];
assert(proposal, "Missing proposal instructions");
const controller = new AbortController();
const demo = await atlasDemo();
try {
  const sam = await connect(demo.url, demo.keys.READER, controller.signal);
  const hit = (await sam.search("Atlas")).find(row => row.title === "Atlas returns");
  assert.equal(hit?.path, "policy/returns.md");
  const policy = await sam.read(hit.path);
  assert.equal(firstQuote(guide), policy.content.trim());
  assert.equal(policy.ratified?.ratified_by, "human:jo");
  assert.equal(policy.ratified.stance, "assert");
  const original = policy.ratified.dissent.find(p => p.principal === "human:li");
  const current = policy.positions.find(p => p.principal === "human:li");
  assert(original?.statement && guide.includes(original.statement), "Check Li’s dissent at ratification");
  assert(current?.statement && guide.includes(current.statement), "Check Li’s current objection");
  assert.notEqual(original.statement, current.statement);
  assert(policy.sources.includes("policy/terms.md"));
  const terms = await sam.read("policy/terms.md");
  assert.equal(terms.validity?.until, "2025-04-01");
  assert(policy.risks.some(risk => risk.kind === "validity-ended"));

  const dev = await connect(demo.url, demo.keys.FIELD, controller.signal);
  const draft = {
    stance: "qualify", confidence: "medium", provenance: "inferred",
    statement: firstQuote(proposal), sources: [],
  };
  for (const label of [stances[draft.stance], "Medium", bases[draft.provenance]]) {
    assert(proposal.includes("**" + label + "**"), "Check the form option " + label);
  }
  const sent = await dev.preview(await dev.read(hit.path), draft).submit();
  assert.equal(sent.principal, "human:dev");
  assert.equal(sent.action, "staged");
  assert(sent.stagedId);
  const again = await sam.read(hit.path);
  assert.equal(again.version, policy.version);
  assert.deepEqual(again.positions, policy.positions);
  assert.deepEqual(again.ratified, policy.ratified);
  console.log("Atlas passed. Sam saw the decision and both objections. Dev’s proposal stayed pending.");
} finally {
  controller.abort();
  await demo.close();
}
