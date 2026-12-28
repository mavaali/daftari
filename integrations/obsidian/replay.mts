// A reproducible cross-client observation, outside the desktop bundle.
// Default mode also works with older servers. --check enforces the two P1
// invariants without pinning an incidental concurrent interleaving.
import assert from "node:assert/strict";
import { Client, StreamableHTTPClientTransport } from "@modelcontextprotocol/client";
import { runLint } from "../../src/curation/lint.js";
import { getStagedActionById } from "../../src/curation/staged-actions.js";
import type { VaultReadResult } from "../../src/tools/read.js";
import { DAFTARI_VERSION } from "../../src/version.js";
import { connect } from "./src/client.js";
import { company } from "./test/company.js";

const team = await company();
const clients: Client[] = [];
const controller = new AbortController();

async function actor(key: "reviewer" | "sales", url = team.url) {
  const client = new Client(
    { name: key, version: "1.0.0" },
    { versionNegotiation: { mode: { pin: "2026-07-28" } } },
  );
  clients.push(client);
  await client.connect(
    new StreamableHTTPClientTransport(new URL(url), {
      requestInit: { headers: { Authorization: `Bearer ${key}` } },
    }),
  );
  const agent = key === "reviewer" ? "human:jo" : "human:asha";
  async function call(name: string, args: Record<string, unknown>) {
    const result = await client.callTool({ name, arguments: args });
    assert(!result.isError && result.structuredContent, JSON.stringify(result.content));
    return result.structuredContent;
  }
  async function read(path: string, run_id?: string) {
    return (await call("vault_read", { path, run_id })) as unknown as VaultReadResult & {
      grounding_at_risk?: { reasons: unknown[] };
    };
  }
  async function write(
    path: string,
    body: string,
    options: { source?: string; run_id?: string; base_version?: string } = {},
  ) {
    const { source, ...rest } = options;
    await call("vault_write", {
      agent,
      path,
      body: `${body}\n`,
      ...rest,
      frontmatter: {
        title: path,
        positions: [],
        collection: "policy",
        created: "2026-12-01",
        domain: "accumulation",
        confidence: "high",
        status: source ? "draft" : "canonical",
        provenance: source ? "synthesized" : "direct",
        sources: source ? [source] : [],
      },
    });
  }
  return { read, write, client };
}

try {
  const policy = await actor("reviewer");
  const sales = await actor("sales");
  const observations = [];
  for (const order of ["unchanged", "before", "after", "untagged", "incidental"] as const) {
    const source = `policy/${order}-terms.md`;
    const brief = `policy/${order}-brief.md`;
    const decision = `policy/${order}-decision.md`;
    const run_id = order === "untagged" ? undefined : `sales-${order}`;
    await policy.write(source, "Returns within 30 days.");
    const observed = await sales.read(source, run_id);
    assert.match(observed.content, /30 days/);
    if (order === "incidental") await sales.read("policy/returns.md", run_id);
    const revise = () =>
      policy.write(source, "Returns within 14 days.", { base_version: observed.version });
    if (order === "before") await revise();
    await sales.write(brief, "Promise 30 days.", { source, run_id });
    if (order === "after" || order === "untagged") await revise();
    await sales.write(decision, "Use the brief.", { source: brief });
    const latest = await policy.read(source);
    const advice = await sales.read(brief);
    const next = await sales.read(decision);
    assert.equal(advice.content.trim(), "Promise 30 days.");
    const changed = ["before", "after", "untagged"].includes(order);
    assert.equal(latest.version !== observed.version, changed);
    assert.equal(
      latest.content.trim(),
      changed ? "Returns within 14 days." : "Returns within 30 days.",
    );
    observations.push({
      order,
      read: observed.content.trim(),
      latest: latest.content.trim(),
      brief: advice.content.trim(),
      cites: advice.frontmatter.sources,
      inputs:
        advice.upstream_staleness?.edges.map((e) => ({
          path: e.unit,
          state: e.staleness,
          reason: e.reason,
          ...(e.unit === source ? { matchesRead: e.read_version === observed.version } : {}),
        })) ?? [],
      briefWarnings: advice.grounding_at_risk?.reasons.length ?? 0,
      decisionWarnings: next.grounding_at_risk?.reasons.length ?? 0,
    });
  }

  // Hold the two positions constant. Change the route and the edit order.
  const field = await connect(team.url, "field", controller.signal);
  const ops = await connect(team.url, "ops", controller.signal);
  const direct = await connect(team.url, "sales", controller.signal);
  const reader = await connect(team.url, "reader", controller.signal);
  const stance = {
    stance: "assert",
    confidence: "high",
    provenance: "direct",
    statement: "The pilot is active.",
    sources: [],
  } as const;
  const dispute = { ...stance, stance: "dispute", statement: "The pilot ended." } as const;
  const approvals = [];
  for (const route of [
    "direct",
    "reviewed",
    "intervening-position",
    "intervening-edit",
    "after-decision",
  ] as const) {
    const target = `policy/${route}.md`;
    await policy.write(target, "The Atlas pilot.");
    const support = async () => ops.preview(await ops.read(target), stance).submit();
    if (route === "direct" || route === "reviewed") await support();
    if (route === "after-decision") {
      await support();
      await direct.preview(await direct.read(target), dispute).submit();
      const vote = await policy.client.callTool({
        name: "vault_consolidate",
        arguments: {
          path: target,
          agent: "human:jo",
          stance: "assert",
          confidence: "high",
          resolve_tensions: "dissent",
        },
      });
      assert(!vote.isError);
    }
    const author = route === "direct" ? direct : field;
    const proposal = await author.preview(await author.read(target), dispute).submit();
    let outcome = "direct";
    if (route !== "direct") {
      const id = proposal.stagedId;
      assert(id);
      if (route === "intervening-position") await support();
      if (route === "intervening-edit") await policy.write(target, "The pilot changed.");
      const result = await policy.client.callTool({
        name: "vault_ratify",
        arguments: {
          id,
          decision: "approve",
          principal: "human:jo",
        },
      });
      const stored = await getStagedActionById(team.root, id);
      assert(stored.ok && stored.value);
      outcome = stored.value.status;
      if (result.isError) {
        const why = JSON.stringify(result.content);
        outcome += /stale/i.test(why)
          ? " (stale)"
          : /another principal/i.test(why)
            ? " (position changed)"
            : " (other refusal)";
      }
    }
    const live = await ops.read(target);
    const hit = (await ops.search("pilot")).find((h) => h.path === target);
    assert(hit, "Search must return the target before comparing warnings.");
    const guidance = `policy/${route}-guidance.md`;
    await sales.write(guidance, "Follow the current terms.", { source: target });
    const downstream = await reader.read(guidance);
    approvals.push({
      route,
      outcome,
      body: live.content.trim(),
      authors: live.positions.map((p) => p.principal),
      contested: live.contested,
      confidence: live.confidence,
      tensions: live.tensionCount,
      searchTensions: hit.contestedCount ?? 0,
      citationWarnings: downstream.supportsGrounding ? downstream.risks.map((r) => r.kind) : null,
      organizationalDecision: !!live.ratified,
      openAtDecisionView: live.ratified?.open_tension_ids.length ?? null,
      dissentAtRatification: live.ratified?.dissent.map((p) => p.principal) ?? [],
    });
  }
  const lint = await runLint(team.root);
  assert(lint.ok);
  if (process.argv.includes("--check")) {
    for (const { order, inputs } of observations) {
      const changed = order === "before" || order === "after";
      const expected =
        order === "untagged"
          ? []
          : order === "incidental"
            ? ["current", "current"]
            : [changed ? "pending-broken" : "current"];
      assert.deepEqual(
        inputs.map((i) => i.state),
        expected,
        `unexpected evidence state: ${order}`,
      );
      if (order !== "untagged")
        assert(
          inputs.some((i) => i.matchesRead),
          `lost read version: ${order}`,
        );
    }
    for (const record of approvals) {
      const stale = record.route.startsWith("intervening-");
      const decided = record.route === "after-decision";
      assert.equal(record.tensions, stale ? 0 : 1, record.route);
      assert.equal(record.searchTensions, record.tensions, record.route);
      assert.equal(record.organizationalDecision, decided, record.route);
      if (stale) assert.match(record.outcome, /^pending/);
      else {
        assert(record.authors.includes(record.route === "direct" ? "human:asha" : "human:dev"));
        if (record.citationWarnings) assert(record.citationWarnings.includes("contested"));
      }
      if (decided) {
        assert.equal(record.openAtDecisionView, 1);
        assert.deepEqual(record.dissentAtRatification, ["human:asha"]);
      }
    }
    assert.deepEqual(lint.value.checks.positionIntegrity, []);
  }
  // Two clients preview the same revision, then submit together. Distinguish
  // a clean refusal from acknowledged work missing on the next read.
  // Give this workload its own fixture to stay under the normal per-user
  // burst limit, even when running on a fast machine.
  const races = [];
  const concurrent = await company();
  try {
    const owner = await actor("reviewer", concurrent.url);
    const supporter = await connect(concurrent.url, "sales", controller.signal);
    const dissenter = await connect(concurrent.url, "ops", controller.signal);
    for (let n = 0; n < 10; n++) {
      const path = `policy/concurrent-${n}.md`;
      await owner.write(path, "The Atlas pilot.");
      const [left, right] = await Promise.all([supporter.read(path), dissenter.read(path)]);
      assert.equal(left.version, right.version);
      const a = supporter.preview(left, stance);
      const b = dissenter.preview(right, dispute);
      const contenders = [
        { submit: a.submit, session: supporter, draft: stance },
        { submit: b.submit, session: dissenter, draft: dispute },
      ];
      if (n % 2) contenders.reverse();
      const attempts = await Promise.allSettled(contenders.map((c) => c.submit()));
      const live = await owner.read(path);
      const authors = (live.frontmatter.positions ?? [])
        .filter((p) => !p.superseded_by)
        .map((p) => p.principal)
        .sort();
      const acknowledged = attempts
        .flatMap((r) => (r.status === "fulfilled" ? [r.value.principal] : []))
        .sort();
      // Model an explicit human review and new preview in the first two
      // cases. Never replay a write whose outcome is unknown.
      const refused = attempts.findIndex(
        (r) => r.status === "rejected" && r.reason?.reviewRequired,
      );
      let afterReview = null;
      if (n < 2 && refused !== -1) {
        const { session, draft } = contenders[refused];
        await session.preview(await session.read(path), draft).submit();
        const after = await owner.read(path);
        afterReview = {
          authors: after.frontmatter.positions?.map((p) => p.principal).sort(),
          open: after.contestedCount,
        };
      }
      if (process.argv.includes("--check")) {
        // Either writer can win the lease, or both can complete in sequence.
        // An unknown outcome is never a safe invitation to submit again.
        assert(acknowledged.length > 0, `No submission succeeded on ${path}`);
        assert.deepEqual(authors, acknowledged, `Unexpected live positions on ${path}`);
        assert.equal(live.contestedCount ?? 0, authors.length === 2 ? 1 : 0, path);
        if (acknowledged.length === 1) {
          assert.notEqual(refused, -1, `Unconfirmed submission on ${path}`);
          if (n < 2) {
            assert.deepEqual(afterReview, { authors: ["human:asha", "human:li"], open: 1 }, path);
          }
        } else {
          assert.deepEqual(authors, ["human:asha", "human:li"], path);
        }
      }
      races.push({
        acknowledged,
        authors,
        open: live.contestedCount ?? 0,
        afterReview,
        missing: acknowledged.filter((p) => !authors.includes(p)),
        refused: attempts.flatMap((r) => (r.status === "rejected" ? [String(r.reason)] : [])),
      });
    }
  } finally {
    await concurrent.close();
  }
  console.log(
    JSON.stringify(
      {
        version: DAFTARI_VERSION,
        citationChecks: (await ops.read("policy/returns.md")).supportsGrounding,
        observations,
        approvals,
        races,
        positionIntegrity: lint.value.checks.positionIntegrity.map((p) => p.path).sort(),
      },
      null,
      2,
    ),
  );
} finally {
  controller.abort();
  await Promise.allSettled(clients.map((c) => c.close()));
  await team.close();
}
