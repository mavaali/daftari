// src/eval/llm-ollama.ts
//
// Single completions on a local Ollama server, through its native API. The
// OpenAI-compatible endpoint cannot set the context window, and Ollama's default
// (4,096 tokens) silently cut anything longer. Here the window is sized to the
// request, and text that still does not fit is an error.

import { err, ok, type Result } from "../frontmatter/types.js";
import {
  type CompleteOpts,
  type CompleteResult,
  completeJsonWithRetry,
  type LlmClient,
  retry,
  sendableTemperature,
} from "./llm.js";
import { createOpenRouterClient } from "./llm-openrouter.js";
import type { CortexEvalError } from "./types.js";

// Digit-heavy text measured 2.1 bytes per token; English prose is nearer 4. Bytes,
// not characters, so non-Latin text gets a larger window.
const MIN_BYTES_PER_TOKEN = 2;
// Ollama reloads the model when the window changes, so use few distinct sizes.
const WINDOW_STEP = 4096;
// A local model reads a long prompt far more slowly than a hosted one.
const TIMEOUT_MS = Number(process.env.DAFTARI_OLLAMA_TIMEOUT_MS) || 300_000;

interface OllamaChatResponse {
  model?: string;
  message?: { content?: unknown };
  done_reason?: string;
  prompt_eval_count?: number;
  eval_count?: number;
}

function windowFor(prompt: string, maxTokens: number): number {
  const tokens = Buffer.byteLength(prompt) / MIN_BYTES_PER_TOKEN + maxTokens;
  return Math.ceil(tokens / WINDOW_STEP) * WINDOW_STEP;
}

/** `baseUrl` is the OpenAI-compatible root (`…/v1`), as ollamaBaseUrl returns it. */
export function createOllamaClient(baseUrl: string, fetchImpl: typeof fetch = fetch): LlmClient {
  const compatible = createOpenRouterClient({ baseUrl, apiKey: "ollama", fetchImpl });
  const url = `${baseUrl.replace(/\/v1$/, "")}/api/chat`;
  const fail = (message: string, retryable: boolean) =>
    err<CortexEvalError>({ kind: "llm", message: `ollama: ${message}`, retryable });

  const complete = async (o: CompleteOpts): Promise<Result<CompleteResult, CortexEvalError>> => {
    const maxTokens = o.maxTokens ?? 4096;
    const temperature = sendableTemperature(o.model, o.temperature);
    let noNativeApi = false;
    const result = await retry<CompleteResult>(async () => {
      let res: Response;
      let json: OllamaChatResponse;
      try {
        res = await fetchImpl(url, {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({
            model: o.model,
            stream: false,
            truncate: false,
            messages: [
              { role: "system", content: o.system },
              { role: "user", content: o.user },
            ],
            options: {
              num_ctx: windowFor(o.system + o.user, maxTokens),
              num_predict: maxTokens,
              ...(temperature !== undefined ? { temperature } : {}),
            },
          }),
          signal: AbortSignal.timeout(TIMEOUT_MS),
        });
        if (!res.ok) {
          const body = (await res.text()).slice(0, 200);
          // Ollama also answers 404 for a model that is not installed. Any other
          // 404 is a different OpenAI-compatible server, with no native API.
          noNativeApi = res.status === 404 && !/model .*not found/.test(body);
          return fail(`http ${res.status}: ${body}`, res.status === 429 || res.status >= 500);
        }
        json = (await res.json()) as OllamaChatResponse;
      } catch (e) {
        return fail(e instanceof Error ? e.message : String(e), true);
      }
      const text = json.message?.content;
      if (typeof text !== "string") return fail("response carried no message content", false);
      return ok({
        text,
        input_tokens: json.prompt_eval_count ?? 0,
        output_tokens: json.eval_count ?? 0,
        stop_reason: json.done_reason === "length" ? "max_tokens" : "end_turn",
        servedModel: json.model,
        effectiveTemperature: temperature,
      });
    });
    return noNativeApi ? compatible.complete(o) : result; // it retries by itself
  };

  return {
    complete,
    completeJson: (o) => completeJsonWithRetry(complete, o),
    completeWithTools: compatible.completeWithTools,
  };
}
