import {
  admit,
  CLOSED,
  clientAddress,
  guessLocked,
  isDisabled,
  LOCKED,
  noteWrongGuess,
  playerKey,
  readAccess,
  readHistory,
  readLimits,
  sameOrigin,
  UNINVITED,
} from "@/lib/guard";
import { buildSystemPrompt } from "@/lib/system-prompt";

export const runtime = "nodejs";
export const maxDuration = 60;

const OPENROUTER_URL = "https://openrouter.ai/api/v1/chat/completions";
const DEFAULT_MODEL = process.env.OPENROUTER_MODEL || "anthropic/claude-sonnet-4.6";

const DROPPED = "The line to the Bureau dropped. Try again.";

const refuse = (status: number, message: string) =>
  new Response(message, { status, headers: { "Cache-Control": "no-store" } });

export async function POST(req: Request) {
  const apiKey = process.env.OPENROUTER_API_KEY;
  if (!apiKey) {
    return new Response("Server missing OPENROUTER_API_KEY", { status: 500 });
  }

  // Every check below runs before any money is spent upstream.
  if (isDisabled(process.env)) return refuse(503, CLOSED);
  if (!sameOrigin(req.headers)) return refuse(403, "Open the game in a browser to play.");
  const limits = readLimits(process.env);
  const access = readAccess(process.env);
  const address = clientAddress(req.headers);
  // Refuse before looking at the code, so guesses past the limit reveal nothing.
  if (access.mode === "invite" && guessLocked(address, Date.now(), limits)) {
    return refuse(429, LOCKED);
  }
  const player = playerKey(req.headers, access);
  if (!player) {
    noteWrongGuess(address, Date.now());
    return refuse(401, UNINVITED);
  }
  if (Number(req.headers.get("content-length") ?? 0) > limits.maxBodyBytes) {
    return refuse(413, "That message is too long.");
  }

  let body: unknown;
  try {
    const raw = await req.text();
    if (Buffer.byteLength(raw) > limits.maxBodyBytes)
      return refuse(413, "That message is too long.");
    body = JSON.parse(raw);
  } catch {
    return refuse(400, "Bad request");
  }
  const history = readHistory(body);
  if (!history) return refuse(400, "Bad request");
  if (history.length > limits.maxTurns) {
    return refuse(409, "This case has run long. Reload the page to start a new game.");
  }
  const verdict = admit(player, Date.now(), limits);
  if (!verdict.ok) return refuse(verdict.status, verdict.message);

  // Guard against abuse: cap history length and per-message size.
  const trimmed = history
    .slice(-40)
    .map((m) => ({ role: m.role, content: m.content.slice(0, 4000) }));

  let upstream: Response;
  try {
    upstream = await fetch(OPENROUTER_URL, {
      method: "POST",
      headers: {
        Authorization: `Bearer ${apiKey}`,
        "Content-Type": "application/json",
        "X-Title": "Berlin Bureau - The Hollow King",
      },
      body: JSON.stringify({
        model: DEFAULT_MODEL,
        stream: true,
        temperature: 0.6,
        max_tokens: 1600,
        messages: [{ role: "system", content: buildSystemPrompt() }, ...trimmed],
      }),
    });
  } catch (error) {
    // DNS, TLS or connection failure: no HTTP status to report.
    console.error(`GM upstream unreachable: ${String(error)}`);
    return refuse(502, DROPPED);
  }

  if (!upstream.ok || !upstream.body) {
    // Log the provider's reply for the operator; never send it to the player.
    const text = await upstream.text().catch(() => "");
    console.error(`GM upstream error (${upstream.status}): ${text.slice(0, 500)}`);
    // Out of credit is 402. A key at its own spend limit answers 403 with
    // "limit exceeded"; any other 403 (moderation, bad model, bad key) is a
    // fault for the operator to read in the log, not a closed game.
    const capped = upstream.status === 403 && /limit exceeded/i.test(text);
    if (upstream.status === 402 || capped) return refuse(503, CLOSED);
    if (upstream.status === 429) return refuse(503, "The line is busy. Try again in a minute.");
    return refuse(502, DROPPED);
  }

  // Re-stream OpenRouter SSE as a plain-text token stream to the client.
  const encoder = new TextEncoder();
  const decoder = new TextDecoder();
  const reader = upstream.body.getReader();
  const stream = new ReadableStream({
    async pull(controller) {
      let buffer = "";
      while (true) {
        const { done, value } = await reader.read();
        if (done) {
          controller.close();
          return;
        }
        buffer += decoder.decode(value, { stream: true });
        const lines = buffer.split("\n");
        buffer = lines.pop() ?? "";
        for (const line of lines) {
          const t = line.trim();
          if (!t.startsWith("data:")) continue;
          const data = t.slice(5).trim();
          if (data === "[DONE]") {
            controller.close();
            return;
          }
          try {
            const json = JSON.parse(data);
            const delta = json.choices?.[0]?.delta?.content;
            if (delta) controller.enqueue(encoder.encode(delta));
          } catch {
            // ignore keep-alive / partial lines
          }
        }
      }
    },
    cancel() {
      reader.cancel().catch(() => {});
    },
  });

  return new Response(stream, {
    headers: { "Content-Type": "text/plain; charset=utf-8", "Cache-Control": "no-store" },
  });
}
