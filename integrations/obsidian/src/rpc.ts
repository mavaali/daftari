import { request as http } from "node:http";
import { request as https } from "node:https";

// Daftari's stateless HTTP dialect. One POST per call. Node's desktop
// transport neither follows redirects nor shares the renderer cookie jar.
const protocol = "2026-07-28";
const maxBytes = 8 * 1024 * 1024;
const invalid = "Unexpected response. Check the Daftari endpoint and server version.";
const uncertain =
  "Submission unconfirmed. Refresh and check your positions or pending proposals before trying again.";
const disconnected = "Disconnected. Connect again to continue.";
const badToken = "Check your personal token and reconnect.";
// Only a known refusal or a stopped preflight can offer a draft for revision.
// A lost response might mean the position has already landed.
export const reviewRequired = (message: string) =>
  Object.assign(new Error(message), { reviewRequired: true });
const responseError = (code: number) => {
  if (code === 401 || code === 403) return badToken;
  if (code === 429 || code === 503) return "The server is busy. Wait a moment and try again.";
  if (code >= 300 && code < 400) return "Redirect refused. Enter the final MCP endpoint.";
  return `Daftari did not accept this request (HTTP ${code}).`;
};

export function endpoint(input: string): string {
  const hint = "Enter an HTTPS endpoint ending in /mcp. HTTP is allowed on loopback only.";
  let url: URL;
  try {
    url = new URL(input.trim());
  } catch {
    throw new Error(hint);
  }
  const local = ["localhost", "127.0.0.1", "[::1]"].includes(url.hostname);
  if (
    (url.protocol !== "https:" && !(url.protocol === "http:" && local)) ||
    url.username ||
    url.password ||
    /[?#]/.test(url.href) ||
    !url.pathname.endsWith("/mcp")
  ) {
    throw new Error(hint);
  }
  return url.href;
}

function post(url: URL, headers: Record<string, string>, body: string, signal: AbortSignal) {
  return new Promise<{ status: number; text: string; stream: boolean }>((resolve, reject) => {
    const send = url.protocol === "https:" ? https : http;
    const fail = () =>
      reject(
        new Error(
          signal.aborted
            ? disconnected
            : "Could not reach Daftari. Check the address and your connection.",
        ),
      );
    const req = send(url, { method: "POST", headers, signal }, (res) => {
      const status = res.statusCode ?? 0;
      const parts: Buffer[] = [];
      let size = 0;
      res.on("error", fail);
      res.on("data", (chunk: Buffer) => {
        size += chunk.length;
        if (size > maxBytes) {
          reject(
            new Error(
              "This response is too large to display. Narrow the search or open a smaller document.",
            ),
          );
          res.destroy();
        } else parts.push(chunk);
      });
      res.on("end", () =>
        resolve({
          status,
          text: Buffer.concat(parts).toString("utf8"),
          stream: res.headers["content-type"]?.startsWith("text/event-stream") === true,
        }),
      );
    });
    const deadline = setTimeout(() => {
      reject(new Error("Daftari timed out. Check your connection."));
      req.destroy();
    }, 25_000);
    req.on("close", () => clearTimeout(deadline));
    req.on("error", fail);
    req.end(body);
  });
}

type RecordValue = Record<string, unknown>;
const object = (value: unknown): value is RecordValue =>
  typeof value === "object" && value !== null && !Array.isArray(value);

// In stateless mode the stream ends with the response to this request.
// Discard heartbeats, notifications and resource links from the text channel.
function unpack(text: string, stream: boolean, id: number): RecordValue | null {
  const events = stream
    ? text.split(/\r?\n\r?\n/).map((event) =>
        event
          .split(/\r?\n/)
          .filter((line) => line.startsWith("data:"))
          .map((line) => line.slice(5).trimStart())
          .join("\n"),
      )
    : [text];
  for (const event of events) {
    if (!event.trim()) continue;
    try {
      const packet: unknown = JSON.parse(event);
      if (
        object(packet) &&
        packet.jsonrpc === "2.0" &&
        packet.id === id &&
        !packet.error &&
        object(packet.result)
      ) {
        return packet.result;
      }
    } catch {
      return null;
    }
  }
  return null;
}

type Tool = "vault_read" | "vault_search" | "vault_assert";

export function transport(address: string, token: string, signal: AbortSignal) {
  const url = new URL(endpoint(address));
  if (!/^[\x21-\x7e]+$/.test(token)) throw new Error(badToken);
  let serial = 0;
  return async (name?: Tool, args: RecordValue = {}) => {
    if (signal.aborted) throw new Error(disconnected);
    const id = ++serial;
    const method = name ? "tools/call" : "tools/list";
    const writing = name === "vault_assert";
    const headers = {
      authorization: `Bearer ${token}`,
      "content-type": "application/json",
      accept: "application/json, text/event-stream",
      "mcp-protocol-version": protocol,
      "mcp-method": method,
      ...(name ? { "mcp-name": name } : {}),
    };
    const body = JSON.stringify({
      jsonrpc: "2.0",
      id,
      method,
      params: {
        _meta: {
          "io.modelcontextprotocol/protocolVersion": protocol,
          "io.modelcontextprotocol/clientCapabilities": {},
        },
        ...(name ? { name, arguments: args } : {}),
      },
    });
    const response = await post(url, headers, body, signal).catch((error) => {
      if (writing) throw new Error(uncertain);
      throw error;
    });
    if (response.status !== 200) {
      if (writing && response.status >= 500) throw new Error(uncertain);
      throw new Error(responseError(response.status));
    }
    const result = unpack(response.text, response.stream, id);
    if (!result) throw new Error(writing ? uncertain : invalid);
    if (!name) return result;
    if (result.isError) {
      const first = Array.isArray(result.content) ? result.content[0] : null;
      // Tool errors may include private paths or configuration. Use fixed copy.
      if (
        writing &&
        object(first) &&
        typeof first.text === "string" &&
        /^(?:Error: )?file is locked by /i.test(first.text)
      ) {
        throw reviewRequired(
          "Another writer holds this document. Your position was not submitted. Review the latest version.",
        );
      }
      if (
        writing &&
        object(first) &&
        typeof first.text === "string" &&
        /access denied/i.test(first.text)
      ) {
        throw new Error("Your account does not have permission to submit a position here.");
      }
      if (writing) throw new Error(uncertain);
      throw new Error(
        name === "vault_read"
          ? "Document unavailable for this account."
          : "Search failed. Check the query or ask your operator.",
      );
    }
    if (!object(result.structuredContent)) throw new Error(writing ? uncertain : invalid);
    return result.structuredContent;
  };
}
