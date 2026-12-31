// OpenRouter LlmClient (src/eval/llm-openrouter.ts): the second model-family
// transport. Same LlmClient contract as createAnthropicClient, backed by
// OpenRouter's OpenAI-compatible /chat/completions endpoint via an injectable
// fetch — so every test here runs hermetically, no network.

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  createOpenRouterClient,
  OPENROUTER_BASE_URL,
  ollamaBaseUrl,
  resolveTransport,
} from "../../src/eval/llm-openrouter.js";
import { createTransportClient } from "../../src/eval/transport.js";

// Minimal fake of the fetch Response surface the client uses.
function fakeRes(status: number, body: unknown) {
  return {
    ok: status >= 200 && status < 300,
    status,
    json: async () => body,
    text: async () => JSON.stringify(body),
  };
}

function okBody(text: string, inTok = 100, outTok = 20) {
  return {
    choices: [{ message: { content: text }, finish_reason: "stop" }],
    usage: { prompt_tokens: inTok, completion_tokens: outTok },
  };
}

const OPTS = { model: "anthropic/claude-haiku-4.5", system: "sys", user: "usr" };

let savedKey: string | undefined;
let savedTransport: string | undefined;
beforeEach(() => {
  savedKey = process.env.OPENROUTER_API_KEY;
  savedTransport = process.env.DAFTARI_LLM_TRANSPORT;
  process.env.OPENROUTER_API_KEY = "sk-or-test";
  delete process.env.DAFTARI_LLM_TRANSPORT;
});
afterEach(() => {
  if (savedKey === undefined) delete process.env.OPENROUTER_API_KEY;
  else process.env.OPENROUTER_API_KEY = savedKey;
  if (savedTransport === undefined) delete process.env.DAFTARI_LLM_TRANSPORT;
  else process.env.DAFTARI_LLM_TRANSPORT = savedTransport;
  vi.restoreAllMocks();
});

describe("createOpenRouterClient — construction", () => {
  it("throws if OPENROUTER_API_KEY is missing", () => {
    delete process.env.OPENROUTER_API_KEY;
    expect(() => createOpenRouterClient()).toThrow(/OPENROUTER_API_KEY/);
  });
});

describe("complete", () => {
  it("POSTs the OpenAI-compatible shape and maps the response", async () => {
    const fetchImpl = vi.fn(async () => fakeRes(200, okBody("hello", 42, 7)));
    const client = createOpenRouterClient({ fetchImpl: fetchImpl as unknown as typeof fetch });

    const r = await client.complete({ ...OPTS, temperature: 0 });
    expect(r.ok).toBe(true);
    if (!r.ok) return;
    expect(r.value.text).toBe("hello");
    expect(r.value.input_tokens).toBe(42);
    expect(r.value.output_tokens).toBe(7);
    // finish_reason is mapped to Anthropic's stop_reason vocabulary so eval
    // traces don't mix vocabularies across transports.
    expect(r.value.stop_reason).toBe("end_turn");

    expect(fetchImpl).toHaveBeenCalledTimes(1);
    const [url, init] = fetchImpl.mock.calls[0] as unknown as [string, RequestInit];
    expect(url).toBe(`${OPENROUTER_BASE_URL}/chat/completions`);
    expect(init.method).toBe("POST");
    const headers = init.headers as Record<string, string>;
    expect(headers.Authorization).toBe("Bearer sk-or-test");
    const body = JSON.parse(String(init.body));
    expect(body.model).toBe("anthropic/claude-haiku-4.5");
    // Zero data retention on every request: OpenRouter routes only to ZDR endpoints
    // and errors (no fallback) when none exists — verified live 2026-09-29.
    expect(body.provider).toEqual({ zdr: true });
    expect(body.max_tokens).toBe(4096);
    expect(body.temperature).toBe(0);
    expect(body.messages).toEqual([
      { role: "system", content: "sys" },
      { role: "user", content: "usr" },
    ]);
  });

  it("surfaces servedModel from the response body and the effective temperature sent", async () => {
    const body = {
      // OpenRouter echoes the served model at the top level of the response.
      model: "anthropic/claude-3-5-haiku",
      choices: [{ message: { content: "hi" }, finish_reason: "stop" }],
      usage: { prompt_tokens: 1, completion_tokens: 1 },
    };
    const fetchImpl = vi.fn(async () => fakeRes(200, body));
    const client = createOpenRouterClient({ fetchImpl: fetchImpl as unknown as typeof fetch });
    const r = await client.complete({ ...OPTS, temperature: 0.2 });
    expect(r.ok).toBe(true);
    if (!r.ok) return;
    expect(r.value.servedModel).toBe("anthropic/claude-3-5-haiku");
    expect(r.value.effectiveTemperature).toBe(0.2);
  });

  it("omits temperature when not set (provider default applies)", async () => {
    const fetchImpl = vi.fn(async () => fakeRes(200, okBody("x")));
    const client = createOpenRouterClient({ fetchImpl: fetchImpl as unknown as typeof fetch });
    await client.complete(OPTS);
    const body = JSON.parse(
      String((fetchImpl.mock.calls[0] as unknown as [string, RequestInit])[1].body),
    );
    expect("temperature" in body).toBe(false);
  });

  it("omits temperature for an anthropic model id that rejects sampling params (bead 4v1q)", async () => {
    const fetchImpl = vi.fn(async () => fakeRes(200, okBody("x")));
    const client = createOpenRouterClient({ fetchImpl: fetchImpl as unknown as typeof fetch });
    const r = await client.complete({
      ...OPTS,
      model: "anthropic/claude-sonnet-5.5",
      temperature: 0,
    });
    const body = JSON.parse(
      String((fetchImpl.mock.calls[0] as unknown as [string, RequestInit])[1].body),
    );
    expect("temperature" in body).toBe(false);
    expect(r.ok).toBe(true);
    if (r.ok) expect(r.value.effectiveTemperature).toBeUndefined();
  });

  it("omits temperature on the tool loop for a model that rejects sampling params", async () => {
    const fetchImpl = vi.fn(async () => fakeRes(200, okBody("x")));
    const client = createOpenRouterClient({ fetchImpl: fetchImpl as unknown as typeof fetch });
    await client.completeWithTools({
      ...OPTS,
      model: "anthropic/claude-opus-4.7",
      temperature: 0,
      tools: [],
      toolHandler: async () => null,
    });
    const body = JSON.parse(
      String((fetchImpl.mock.calls[0] as unknown as [string, RequestInit])[1].body),
    );
    expect("temperature" in body).toBe(false);
  });

  it("retries a 429 then succeeds", async () => {
    const fetchImpl = vi
      .fn()
      .mockResolvedValueOnce(fakeRes(429, { error: "rate limited" }))
      .mockResolvedValueOnce(fakeRes(200, okBody("after retry")));
    const client = createOpenRouterClient({ fetchImpl: fetchImpl as unknown as typeof fetch });
    const r = await client.complete(OPTS);
    expect(r.ok).toBe(true);
    if (r.ok) expect(r.value.text).toBe("after retry");
    expect(fetchImpl).toHaveBeenCalledTimes(2);
  });

  it("arms a per-request abort timeout signal", async () => {
    const fetchImpl = vi.fn(async () => fakeRes(200, okBody("x")));
    const client = createOpenRouterClient({ fetchImpl: fetchImpl as unknown as typeof fetch });
    await client.complete(OPTS);
    const init = (fetchImpl.mock.calls[0] as unknown as [string, RequestInit])[1];
    expect(init.signal).toBeInstanceOf(AbortSignal);
  });

  it("retries when a request aborts on timeout (TimeoutError is transport-transient)", async () => {
    const timeoutErr = new DOMException("The operation timed out", "TimeoutError");
    const fetchImpl = vi
      .fn()
      .mockRejectedValueOnce(timeoutErr)
      .mockResolvedValueOnce(fakeRes(200, okBody("after timeout")));
    const client = createOpenRouterClient({ fetchImpl: fetchImpl as unknown as typeof fetch });
    const r = await client.complete(OPTS);
    expect(r.ok).toBe(true);
    if (r.ok) expect(r.value.text).toBe("after timeout");
    expect(fetchImpl).toHaveBeenCalledTimes(2);
  });

  it("a 4xx (non-429) fails fast without retry, carrying status + body snippet", async () => {
    const fetchImpl = vi.fn(async () => fakeRes(400, { error: { message: "bad model slug" } }));
    const client = createOpenRouterClient({ fetchImpl: fetchImpl as unknown as typeof fetch });
    const r = await client.complete(OPTS);
    expect(r.ok).toBe(false);
    if (r.ok) return;
    expect(r.error.kind).toBe("llm");
    expect(r.error.retryable).toBe(false);
    expect(r.error.message).toMatch(/400/);
    expect(r.error.message).toMatch(/bad model slug/);
    expect(fetchImpl).toHaveBeenCalledTimes(1);
  });

  it("a response with no message content is an error, not an empty success", async () => {
    const fetchImpl = vi.fn(async () => fakeRes(200, { choices: [], usage: {} }));
    const client = createOpenRouterClient({ fetchImpl: fetchImpl as unknown as typeof fetch });
    const r = await client.complete(OPTS);
    expect(r.ok).toBe(false);
    if (!r.ok) expect(r.error.message).toMatch(/content/i);
  });

  it("a thrown network error is retried, then surfaces as an llm error", async () => {
    const fetchImpl = vi
      .fn()
      .mockRejectedValueOnce(new Error("ECONNRESET"))
      .mockResolvedValueOnce(fakeRes(200, okBody("recovered")));
    const client = createOpenRouterClient({ fetchImpl: fetchImpl as unknown as typeof fetch });
    const r = await client.complete(OPTS);
    expect(r.ok).toBe(true);
    if (r.ok) expect(r.value.text).toBe("recovered");
  });

  it.each([
    ["length", "max_tokens"],
    ["content_filter", "refusal"],
  ])("maps finish_reason '%s' to '%s'", async (finish, stop) => {
    const body = {
      choices: [{ message: { content: "cut" }, finish_reason: finish }],
      usage: { prompt_tokens: 1, completion_tokens: 1 },
    };
    const fetchImpl = vi.fn(async () => fakeRes(200, body));
    const client = createOpenRouterClient({ fetchImpl: fetchImpl as unknown as typeof fetch });
    const r = await client.complete(OPTS);
    expect(r.ok).toBe(true);
    if (r.ok) expect(r.value.stop_reason).toBe(stop);
  });

  it("reports a declined request with null content as declined, in one call", async () => {
    const body = { choices: [{ message: { content: null }, finish_reason: "content_filter" }] };
    const fetchImpl = vi.fn(async () => fakeRes(200, body));
    const client = createOpenRouterClient({ fetchImpl: fetchImpl as unknown as typeof fetch });
    const r = await client.completeJson({ ...OPTS, schema: {} });
    expect(r.ok).toBe(false);
    if (!r.ok) expect(JSON.stringify(r.error)).toContain("declined");
    expect(fetchImpl).toHaveBeenCalledTimes(1);
  });

  it("an OpenRouter error body on HTTP 200 with a transient code is retried", async () => {
    const fetchImpl = vi
      .fn()
      .mockResolvedValueOnce(fakeRes(200, { error: { code: 502, message: "provider hiccup" } }))
      .mockResolvedValueOnce(fakeRes(200, okBody("after embedded 502")));
    const client = createOpenRouterClient({ fetchImpl: fetchImpl as unknown as typeof fetch });
    const r = await client.complete(OPTS);
    expect(r.ok).toBe(true);
    if (r.ok) expect(r.value.text).toBe("after embedded 502");
    expect(fetchImpl).toHaveBeenCalledTimes(2);
  });

  it("an OpenRouter error body on HTTP 200 with a non-transient code fails with ITS message", async () => {
    const fetchImpl = vi.fn(async () =>
      fakeRes(200, { error: { code: 403, message: "moderation blocked" } }),
    );
    const client = createOpenRouterClient({ fetchImpl: fetchImpl as unknown as typeof fetch });
    const r = await client.complete(OPTS);
    expect(r.ok).toBe(false);
    if (r.ok) return;
    expect(r.error.retryable).toBe(false);
    expect(r.error.message).toMatch(/moderation blocked/);
    expect(fetchImpl).toHaveBeenCalledTimes(1);
  });

  it("flattens array content parts (multi-part providers) like the anthropic multi-block join", async () => {
    const body = {
      choices: [
        {
          message: {
            content: [
              { type: "text", text: "part one " },
              { type: "reasoning", text: "IGNORED" },
              { type: "text", text: "part two" },
            ],
          },
          finish_reason: "stop",
        },
      ],
      usage: { prompt_tokens: 1, completion_tokens: 1 },
    };
    const fetchImpl = vi.fn(async () => fakeRes(200, body));
    const client = createOpenRouterClient({ fetchImpl: fetchImpl as unknown as typeof fetch });
    const r = await client.complete(OPTS);
    expect(r.ok).toBe(true);
    if (r.ok) expect(r.value.text).toBe("part one part two");
  });

  it("a body that fails to parse (json() throws) is retried", async () => {
    const broken = {
      ok: true,
      status: 200,
      json: async () => {
        throw new Error("Unexpected end of JSON input");
      },
      text: async () => "",
    };
    const fetchImpl = vi
      .fn()
      .mockResolvedValueOnce(broken)
      .mockResolvedValueOnce(fakeRes(200, okBody("after body reset")));
    const client = createOpenRouterClient({ fetchImpl: fetchImpl as unknown as typeof fetch });
    const r = await client.complete(OPTS);
    expect(r.ok).toBe(true);
    if (r.ok) expect(r.value.text).toBe("after body reset");
  });
});

describe("completeJson", () => {
  it("embeds the schema in system, strips fences, and parses", async () => {
    const fetchImpl = vi.fn(async () =>
      fakeRes(200, okBody('```json\n{"related": true, "premise": "A"}\n```')),
    );
    const client = createOpenRouterClient({ fetchImpl: fetchImpl as unknown as typeof fetch });
    const r = await client.completeJson({ ...OPTS, schema: { type: "object" } });
    expect(r.ok).toBe(true);
    if (r.ok) expect(r.value.parsed).toEqual({ related: true, premise: "A" });

    const body = JSON.parse(
      String((fetchImpl.mock.calls[0] as unknown as [string, RequestInit])[1].body),
    );
    const sys = body.messages[0].content as string;
    expect(sys).toMatch(/Return JSON matching/);
    expect(sys).toMatch(/"type": "object"/);
  });

  it("recovers JSON from a fenced block with leading prose (local-model preamble case)", async () => {
    const text =
      'Here is the JSON you asked for:\n\n```json\n{"related": true, "premise": "B"}\n```';
    const fetchImpl = vi.fn(async () => fakeRes(200, okBody(text)));
    const client = createOpenRouterClient({ fetchImpl: fetchImpl as unknown as typeof fetch });
    const r = await client.completeJson({ ...OPTS, schema: { type: "object" } });
    expect(r.ok).toBe(true);
    if (r.ok) expect(r.value.parsed).toEqual({ related: true, premise: "B" });
  });

  it("recovers a bare object preceded by reasoning preamble (no fence)", async () => {
    const text = 'Sure, here you go:\n{"related": false, "premise": "C"}';
    const fetchImpl = vi.fn(async () => fakeRes(200, okBody(text)));
    const client = createOpenRouterClient({ fetchImpl: fetchImpl as unknown as typeof fetch });
    const r = await client.completeJson({ ...OPTS, schema: { type: "object" } });
    expect(r.ok).toBe(true);
    if (r.ok) expect(r.value.parsed).toEqual({ related: false, premise: "C" });
  });

  it("unparseable output → non-retryable llm error with an output snippet", async () => {
    const fetchImpl = vi.fn(async () => fakeRes(200, okBody("not json at all")));
    const client = createOpenRouterClient({ fetchImpl: fetchImpl as unknown as typeof fetch });
    const r = await client.completeJson({ ...OPTS, schema: {} });
    expect(r.ok).toBe(false);
    if (r.ok) return;
    expect(r.error.retryable).toBe(false);
    expect(r.error.message).toMatch(/not json at all/);
  });
});

// The former not-supported stub is gone: completeWithTools is implemented
// (OpenAI function-calling loop) — see the dedicated describe block below.

describe("resolveTransport", () => {
  it("defaults to anthropic with no flag and no env", () => {
    const r = resolveTransport(undefined);
    expect(r).toEqual({ ok: true, value: "anthropic" });
  });

  it("explicit 'openrouter' wins", () => {
    const r = resolveTransport("openrouter");
    expect(r).toEqual({ ok: true, value: "openrouter" });
  });

  it("falls back to DAFTARI_LLM_TRANSPORT when no explicit value", () => {
    process.env.DAFTARI_LLM_TRANSPORT = "openrouter";
    const r = resolveTransport(undefined);
    expect(r).toEqual({ ok: true, value: "openrouter" });
  });

  it("an explicit value overrides the env var", () => {
    process.env.DAFTARI_LLM_TRANSPORT = "openrouter";
    const r = resolveTransport("anthropic");
    expect(r).toEqual({ ok: true, value: "anthropic" });
  });

  it("is case-insensitive", () => {
    const r = resolveTransport("OpenRouter");
    expect(r).toEqual({ ok: true, value: "openrouter" });
  });

  it("rejects unknown transports, naming the valid ones", () => {
    const r = resolveTransport("gemini");
    expect(r.ok).toBe(false);
    if (!r.ok) expect(r.error.message).toMatch(/anthropic.*openrouter|openrouter.*anthropic/);
  });

  it("rejects a malformed env var too (a typo must not silently mean anthropic)", () => {
    process.env.DAFTARI_LLM_TRANSPORT = "openroutr";
    const r = resolveTransport(undefined);
    expect(r.ok).toBe(false);
  });

  it("an explicit empty string falls through to the env var, not to anthropic", () => {
    process.env.DAFTARI_LLM_TRANSPORT = "openrouter";
    const r = resolveTransport("");
    expect(r).toEqual({ ok: true, value: "openrouter" });
  });

  it("trims whitespace from the env var (launchd/cron quoting mishaps)", () => {
    process.env.DAFTARI_LLM_TRANSPORT = " openrouter ";
    const r = resolveTransport(undefined);
    expect(r).toEqual({ ok: true, value: "openrouter" });
  });
});

// The OpenAI-style function-calling loop (completeWithTools): tools go up as
// {type:"function"}, arguments come back JSON-encoded, results echo back as
// role:"tool" messages, and the loop ends on the first round with no calls.
describe("createOpenRouterClient — completeWithTools", () => {
  const TOOL_OPTS = {
    ...OPTS,
    tools: [{ name: "vault_read", description: "read a doc", input_schema: { type: "object" } }],
  };

  function toolCallBody(name: string, args: string, id?: string) {
    return {
      choices: [
        {
          message: {
            content: null,
            tool_calls: [{ id, type: "function", function: { name, arguments: args } }],
          },
          finish_reason: "tool_calls",
        },
      ],
      usage: { prompt_tokens: 50, completion_tokens: 10 },
    };
  }

  // Shape of the OpenAI-compatible request body captured off the mocked
  // fetch, just the fields these tests assert on.
  type ChatRequestBody = {
    tools?: Array<{ type: string; function: { name: string } }>;
    messages: Array<{ role: string; content?: unknown; tool_call_id?: string }>;
  };

  it("executes tool calls and returns the final answer with accumulated usage", async () => {
    const bodies: ChatRequestBody[] = [];
    const fetchImpl = vi
      .fn()
      .mockImplementationOnce(async (_url: string, init: RequestInit) => {
        bodies.push(JSON.parse(String(init.body)));
        return fakeRes(200, toolCallBody("vault_read", '{"path":"a.md"}', "call_1"));
      })
      .mockImplementationOnce(async (_url: string, init: RequestInit) => {
        bodies.push(JSON.parse(String(init.body)));
        return fakeRes(200, okBody("final answer", 60, 30));
      });
    const handler = vi.fn().mockResolvedValue({ content: "doc body" });
    const client = createOpenRouterClient({ fetchImpl: fetchImpl as unknown as typeof fetch });

    const r = await client.completeWithTools({ ...TOOL_OPTS, toolHandler: handler });
    expect(r.ok).toBe(true);
    if (!r.ok) return;
    expect(r.value.text).toBe("final answer");
    expect(r.value.input_tokens).toBe(110);
    expect(r.value.output_tokens).toBe(40);
    expect(r.value.tool_calls).toHaveLength(1);
    expect(r.value.tool_calls[0]).toMatchObject({
      tool: "vault_read",
      input: { path: "a.md" },
      output: { content: "doc body" },
    });
    expect(handler).toHaveBeenCalledWith("vault_read", { path: "a.md" });

    // Round 1 request carries OpenAI-style tools; round 2 echoes the
    // assistant tool_calls turn and the role:"tool" result.
    expect(bodies[0].tools?.[0]).toMatchObject({
      type: "function",
      function: { name: "vault_read" },
    });
    const roles = bodies[1].messages.map((m) => m.role);
    expect(roles).toEqual(["system", "user", "assistant", "tool"]);
    expect(bodies[1].messages[3]).toMatchObject({
      tool_call_id: "call_1",
      content: JSON.stringify({ content: "doc body" }),
    });
  });

  it("hands malformed arguments to the handler as the raw string", async () => {
    const fetchImpl = vi
      .fn()
      .mockImplementationOnce(async () => fakeRes(200, toolCallBody("vault_read", "{not json")))
      .mockImplementationOnce(async () => fakeRes(200, okBody("done")));
    const handler = vi.fn().mockResolvedValue("ok");
    const client = createOpenRouterClient({ fetchImpl: fetchImpl as unknown as typeof fetch });

    const r = await client.completeWithTools({ ...TOOL_OPTS, toolHandler: handler });
    expect(r.ok).toBe(true);
    expect(handler).toHaveBeenCalledWith("vault_read", "{not json");
  });

  it("fails with maxRounds exceeded when the model never stops calling tools", async () => {
    const fetchImpl = vi
      .fn()
      .mockImplementation(async () => fakeRes(200, toolCallBody("vault_read", "{}")));
    const handler = vi.fn().mockResolvedValue("ok");
    const client = createOpenRouterClient({ fetchImpl: fetchImpl as unknown as typeof fetch });

    const r = await client.completeWithTools({ ...TOOL_OPTS, toolHandler: handler, maxRounds: 3 });
    expect(r.ok).toBe(false);
    if (r.ok) return;
    expect(r.error.message).toContain("exceeded maxRounds (3)");
    expect(fetchImpl).toHaveBeenCalledTimes(3);
  });

  it("records a thrown tool handler as tool_error and keeps going", async () => {
    const fetchImpl = vi
      .fn()
      .mockImplementationOnce(async () => fakeRes(200, toolCallBody("vault_read", "{}")))
      .mockImplementationOnce(async () => fakeRes(200, okBody("recovered")));
    const handler = vi.fn().mockRejectedValue(new Error("boom"));
    const client = createOpenRouterClient({ fetchImpl: fetchImpl as unknown as typeof fetch });

    const r = await client.completeWithTools({ ...TOOL_OPTS, toolHandler: handler });
    expect(r.ok).toBe(true);
    if (!r.ok) return;
    expect(r.value.text).toBe("recovered");
    expect(r.value.tool_calls[0].output).toEqual({ tool_error: "boom" });
  });
});

describe("ollama transport (loopback-only)", () => {
  const saved = { ...process.env };
  afterEach(() => {
    process.env = { ...saved };
  });

  it("resolves 'ollama' as a transport", () => {
    const r = resolveTransport("ollama");
    expect(r.ok && r.value).toBe("ollama");
  });

  it("defaults to the local Ollama OpenAI-compatible endpoint", () => {
    delete process.env.DAFTARI_OLLAMA_BASE_URL;
    expect(ollamaBaseUrl()).toBe("http://127.0.0.1:11434/v1");
  });

  it("refuses an off-host base URL — the transport's guarantee is on-machine", () => {
    process.env.DAFTARI_OLLAMA_BASE_URL = "https://ollama.example.com/v1";
    expect(() => ollamaBaseUrl()).toThrow(/loopback-only/);
    const c = createTransportClient("ollama");
    expect(c.ok).toBe(false);
  });

  it("needs no API key and never falls through to Anthropic", () => {
    delete process.env.OPENROUTER_API_KEY;
    delete process.env.ANTHROPIC_API_KEY;
    delete process.env.DAFTARI_OLLAMA_BASE_URL;
    expect(createTransportClient("ollama").ok).toBe(true);
    expect(createTransportClient("anthropic").ok).toBe(false);
  });

  it("posts to the injected base URL", async () => {
    const fetchImpl = vi.fn(async () =>
      fakeRes(200, { choices: [{ message: { content: "ok" } }] }),
    );
    const client = createOpenRouterClient({
      fetchImpl: fetchImpl as unknown as typeof fetch,
      baseUrl: "http://127.0.0.1:11434/v1",
      apiKey: "ollama",
    });
    await client.complete({ model: "qwen3:14b", system: "s", user: "u" });
    expect(String(fetchImpl.mock.calls[0][0])).toBe("http://127.0.0.1:11434/v1/chat/completions");
  });
});
