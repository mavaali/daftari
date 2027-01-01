import { describe, expect, it } from "vitest";
import { createOllamaClient } from "../../src/eval/llm-ollama.js";

const BASE = "http://127.0.0.1:11434/v1";
type Call = { url: string; body: Record<string, unknown> & { options: Record<string, number> } };

function setup(...replies: Array<[number, unknown]>) {
  const calls: Call[] = [];
  const fetchImpl = (async (url: string, init: { body: string }) => {
    calls.push({ url, body: JSON.parse(init.body) });
    const [status, body] = replies[Math.min(calls.length, replies.length) - 1] as [number, unknown];
    return new Response(JSON.stringify(body), { status });
  }) as unknown as typeof fetch;
  return { calls, client: createOllamaClient(BASE, fetchImpl) };
}
const reply = (content: string, over = {}): [number, unknown] => [
  200,
  {
    model: "served",
    message: { content },
    done_reason: "stop",
    prompt_eval_count: 7,
    eval_count: 3,
    ...over,
  },
];
const ask = (user: string) => ({ model: "m", system: "s", user, temperature: 0 });

describe("createOllamaClient", () => {
  it("asks for a window that fits the prompt and the answer, and never a cut prompt", async () => {
    const { calls, client } = setup(reply("hi"));
    await client.complete(ask("x".repeat(16000)));
    expect(calls[0]?.url).toBe("http://127.0.0.1:11434/api/chat");
    expect(calls[0]?.body).toMatchObject({ stream: false, truncate: false });
    expect(calls[0]?.body.options).toEqual({
      num_ctx: 12288, // 8,000 to read and 4,096 to answer, in steps of 4,096
      num_predict: 4096,
      temperature: 0,
    });
  });

  it("gives non-Latin text a larger window than the same number of Latin letters", async () => {
    const { calls, client } = setup(reply("hi"));
    await client.complete(ask("x".repeat(6000)));
    await client.complete(ask("नमस्ते".repeat(1000)));
    const [latin, hindi] = calls.map((c) => c.body.options.num_ctx as number);
    expect(hindi).toBeGreaterThan(latin as number);
  });

  it("maps the reply, and reports an answer that ran out of room", async () => {
    const { client } = setup(reply("hi", { done_reason: "length" }));
    expect(await client.complete(ask("q"))).toEqual({
      ok: true,
      value: {
        text: "hi",
        input_tokens: 7,
        output_tokens: 3,
        stop_reason: "max_tokens",
        servedModel: "served",
        effectiveTemperature: 0,
      },
    });
  });

  it("reports a prompt that does not fit, without retrying", async () => {
    const { calls, client } = setup([400, { error: "exceeds the available context size" }]);
    const r = await client.complete(ask("q"));
    expect(r.ok ? "" : r.error.message).toMatch(/ollama: http 400.*exceeds/);
    expect(calls).toHaveLength(1);
  });

  it("reports a reply with no content", async () => {
    const { client } = setup([200, {}]);
    expect((await client.complete(ask("q"))).ok).toBe(false);
  });

  it("says so when the model is not installed", async () => {
    const { calls, client } = setup([404, { error: "model 'm' not found" }]);
    const r = await client.complete(ask("q"));
    expect(r.ok ? "" : r.error.message).toMatch(/model 'm' not found/);
    expect(calls).toHaveLength(1);
  });

  it("marks a reply that is not JSON as answered, and a failed request as not", async () => {
    const json = { ...ask("q"), schema: {} };
    const garbled = await setup(reply("say")).client.completeJson(json);
    const failed = await setup([400, {}]).client.completeJson(json);
    expect(garbled).toMatchObject({ ok: false, error: { answered: true } });
    expect(failed.ok ? {} : failed.error).not.toHaveProperty("answered");
  });

  it("does not multiply retries when it falls back", async () => {
    const { calls, client } = setup([404, "not found"], [500, {}]);
    expect((await client.complete(ask("q"))).ok).toBe(false);
    expect(calls.filter((c) => c.url.endsWith("/api/chat"))).toHaveLength(1);
  }, 120_000);

  it("uses the OpenAI-compatible address when there is no native API", async () => {
    const { calls, client } = setup(
      [404, "not found"],
      [200, { choices: [{ message: { content: "hi" }, finish_reason: "stop" }] }],
    );
    const r = await client.complete(ask("q"));
    expect(r.ok && r.value.text).toBe("hi");
    expect(calls[1]?.url).toBe(`${BASE}/chat/completions`);
  });
});
