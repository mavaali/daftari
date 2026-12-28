import { once } from "node:events";
import { createServer, type ServerResponse } from "node:http";
import { afterEach, expect, it } from "vitest";
import { connect, endpoint } from "../src/client.js";
import { transport } from "../src/rpc.js";

let cleanup: (() => void) | undefined;
afterEach(() => {
  cleanup?.();
});

async function listener(reply: (out: ServerResponse, id: number) => void) {
  const calls: string[] = [];
  const server = createServer(async (req, res) => {
    const parts: Buffer[] = [];
    for await (const part of req) parts.push(part);
    const rpc = JSON.parse(Buffer.concat(parts).toString("utf8"));
    calls.push(rpc.params.name ?? rpc.method);
    reply(res, rpc.id);
  });
  cleanup = () => {
    server.close();
    server.closeAllConnections();
  };
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  const address = server.address();
  if (!address || typeof address === "string") throw new Error("No TCP address");
  const url = endpoint(`http://127.0.0.1:${address.port}/mcp`);
  return { url, calls, call: transport(url, "fixture", new AbortController().signal) };
}

it("matches the response ID in an event stream with heartbeats and notifications", async () => {
  const service = await listener((res, id) => {
    res.setHeader("content-type", "text/event-stream; charset=utf-8");
    res.write(': ping\r\n\r\ndata: {"jsonrpc":"2.0","method":"notifications/message"}\r\n\r\n');
    res.end(
      "data: " +
        JSON.stringify({ jsonrpc: "2.0", id, result: { structuredContent: { hits: [] } } }) +
        "\r\n\r\n",
    );
  });
  await expect(service.call("vault_search")).resolves.toEqual({ hits: [] });
});

it("keeps a mismatched reply out of the current tab", async () => {
  const service = await listener((res, id) => {
    res.end(
      JSON.stringify({ jsonrpc: "2.0", id: id + 1, result: { structuredContent: { hits: [] } } }),
    );
  });
  await expect(service.call("vault_search")).rejects.toThrow(/unexpected/i);
});

it("refuses a redirect without making another request", async () => {
  const service = await listener((res) => {
    res.writeHead(307, { location: "/another/mcp" }).end();
  });
  await expect(service.call()).rejects.toThrow(/redirect/i);
  expect(service.calls).toEqual(["tools/list"]);
});

it("treats a lost acknowledgement as indeterminate and does not replay the write", async () => {
  const service = await listener((res) => {
    res.destroy();
  });
  await expect(service.call("vault_assert")).rejects.toThrow(/unconfirmed/i);
  expect(service.calls).toEqual(["vault_assert"]);
});

it("distinguishes a refused lock from a lost acknowledgement without echoing the holder", async () => {
  const service = await listener((res, id) => {
    const result = {
      isError: true,
      content: [
        {
          type: "text",
          text: "Error: file is locked by fixture-holder: policy/a.md (expires in 60000ms)",
        },
      ],
    };
    res.end(JSON.stringify({ jsonrpc: "2.0", id, result }));
  });
  const attempt = service.call("vault_assert");
  await expect(attempt).rejects.toMatchObject({
    reviewRequired: true,
    message: expect.stringMatching(/another writer/i),
  });
  await expect(attempt).rejects.not.toThrow(/fixture-holder/i);
  expect(service.calls).toEqual(["vault_assert"]);
});

it("rejects an invalid search result instead of rendering a partially valid list", async () => {
  const service = await listener((res, id) => {
    const result =
      id === 1
        ? { tools: [{ name: "vault_search" }, { name: "vault_read" }] }
        : {
            structuredContent: {
              hits: [
                { path: "policy/a.md", title: "A", status: "draft" },
                { path: "policy/b.md", title: "B", status: 42 },
              ],
            },
          };
    res.end(JSON.stringify({ jsonrpc: "2.0", id, result }));
  });
  const session = await connect(service.url, "fixture", new AbortController().signal);
  await expect(session.search("pilot")).rejects.toThrow(/incomplete/i);
});
