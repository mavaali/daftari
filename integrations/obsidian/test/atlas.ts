import { randomUUID } from "node:crypto";
import { Client, StreamableHTTPClientTransport } from "@modelcontextprotocol/client";
import { connect } from "../src/client.js";
import { company } from "./company.js";

// Keep the demo on the same paths a real employee and reviewer use. None of
// these synthetic keys, contents or tools are bundled into the desktop plugin.
export async function atlasDemo() {
  const keys = {
    READER: randomUUID(),
    SALES: randomUUID(),
    OPS: randomUUID(),
    FIELD: randomUUID(),
    REVIEWER: randomUUID(),
  };
  const team = await company("full", false, keys);
  const reviewer = new Client(
    { name: "reviewer", version: "1.0.0" },
    { versionNegotiation: { mode: { pin: "2026-07-28" } } },
  );
  const controller = new AbortController();
  try {
    const path = "policy/returns.md";
    const sales = await connect(team.url, keys.SALES, controller.signal);
    const ops = await connect(team.url, keys.OPS, controller.signal);
    const before = await sales.read(path);
    const support = {
      stance: "assert",
      confidence: "high",
      provenance: "direct",
      statement: "The launch agreement includes a 30-day return window.",
      sources: ["policy/terms.md"],
    } as const;
    await sales.preview(before, support).submit();
    const dispute = {
      ...support,
      stance: "dispute",
      statement: "Only the pilot included the longer return window.",
    } as const;
    await ops.preview(await ops.read(path), dispute).submit();
    const contested = await sales.read(path);
    await reviewer.connect(
      new StreamableHTTPClientTransport(new URL(team.url), {
        requestInit: { headers: { Authorization: `Bearer ${keys.REVIEWER}` } },
      }),
    );
    const ruling = await reviewer.callTool({
      name: "vault_consolidate",
      arguments: {
        path,
        agent: "human:jo",
        stance: "assert",
        confidence: "high",
        resolve_tensions: "dissent",
      },
    });
    if (ruling.isError) throw new Error("Could not prepare the Atlas decision.");
    const decided = await ops.read(path);
    await ops
      .preview(decided, {
        ...dispute,
        statement: "Operations confirms 14 days for all orders after the pilot.",
      })
      .submit();
    const challenged = await sales.read(path);
    return {
      ...team,
      keys: { READER: keys.READER, FIELD: keys.FIELD, OPS: keys.OPS },
      before,
      contested,
      decided,
      challenged,
    };
  } catch (error) {
    await team.close();
    throw error;
  } finally {
    controller.abort();
    await reviewer.close();
  }
}
