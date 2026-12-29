import { readFileSync } from "node:fs";
import { load } from "js-yaml";
import { afterEach, describe, expect, it, vi } from "vitest";
import { publishMcp } from "../scripts/publish-mcp.mjs";

const pkg = { name: "daftari", version: "3.21.0", mcpName: "io.github.mavaali/daftari" };
const ready = () => Response.json(pkg);
const missing = () => new Response(null, { status: 404 });
const success = { status: 0, stdout: "ok", stderr: "" };
const transient = {
  code: "package_version_not_found",
  registryType: "npm",
  retryable: true,
  retryAfterSeconds: 15,
};

// mcp-publisher v1.8.1 wraps a JSON registry problem in one stderr line.
function rejected(problem: unknown) {
  return {
    status: 1,
    stdout: "",
    stderr: `Error: publish failed: server returned status 400: ${JSON.stringify(problem)}\n`,
  };
}

function fixture() {
  vi.useFakeTimers();
  const request = vi.fn(async () => ready());
  const publisher = vi.fn().mockReturnValue(success);
  const sleep = vi.fn(async (ms: number) => vi.advanceTimersByTime(ms));
  const run = () => publishMcp(pkg, { request, publisher, sleep, log: vi.fn() });
  return { run, request, publisher, sleep };
}

afterEach(() => {
  vi.useRealTimers();
});

describe("MCP publication after npm", () => {
  it("checks the exact public version before logging in and publishing once", async () => {
    const { run, request, publisher, sleep } = fixture();
    await run();
    expect(request).toHaveBeenCalledWith(
      "https://registry.npmjs.org/daftari/3.21.0",
      expect.objectContaining({ signal: expect.any(AbortSignal) }),
    );
    expect(request).toHaveBeenCalledBefore(publisher);
    expect(publisher.mock.calls.map(([args]) => args)).toEqual([
      ["login", "github-oidc"],
      ["publish"],
    ]);
    expect(sleep).not.toHaveBeenCalled();
  });

  it("waits through npm 404s, then retries only MCP after a temporary rejection", async () => {
    const { run, request, publisher, sleep } = fixture();
    request.mockResolvedValueOnce(missing()).mockResolvedValueOnce(missing());
    publisher.mockReturnValueOnce(success).mockReturnValueOnce(rejected(transient));
    await run();
    expect(request).toHaveBeenCalledTimes(3);
    expect(request.mock.invocationCallOrder[2]).toBeLessThan(publisher.mock.invocationCallOrder[0]);
    expect(publisher.mock.calls.map(([args]) => args)).toEqual([
      ["login", "github-oidc"],
      ["publish"],
      ["publish"],
    ]);
    expect(sleep.mock.calls.flat()).toEqual([10_000, 10_000, 15_000]);
  });

  it.each([{ name: "other" }, { version: "3.21.1" }, { mcpName: "other" }])(
    "refuses mismatched npm metadata %j",
    async (wrong) => {
      const { run, request, publisher } = fixture();
      request.mockResolvedValueOnce(Response.json({ ...pkg, ...wrong }));
      await expect(run()).rejects.toThrow(/metadata/);
      expect(publisher).not.toHaveBeenCalled();
    },
  );

  it("stops on non-404 npm errors before login", async () => {
    const { run, request, publisher, sleep } = fixture();
    request.mockResolvedValueOnce(new Response(null, { status: 403 }));
    await expect(run()).rejects.toThrow(/403/);
    expect(publisher).not.toHaveBeenCalled();
    expect(sleep).not.toHaveBeenCalled();
  });

  it("never retries login failures", async () => {
    const { run, publisher } = fixture();
    publisher.mockReturnValueOnce(rejected(transient));
    await expect(run()).rejects.toThrow(/login/);
    expect(publisher).toHaveBeenCalledTimes(1);
  });

  it("stops when npm is unreachable", async () => {
    const { run, request, publisher, sleep } = fixture();
    request.mockRejectedValueOnce(new Error("Connection interrupted"));
    await expect(run()).rejects.toThrow(/interrupted/);
    expect(request).toHaveBeenCalledTimes(1);
    expect(publisher).not.toHaveBeenCalled();
    expect(sleep).not.toHaveBeenCalled();
  });

  it.each([
    { signal: "SIGTERM" },
    { error: new Error("timed out") },
    { stderr: "Error: publish failed: server returned status 400: {broken}" },
    { stderr: "Error: publish failed: 404 package_version_not_found" },
  ])("stops on an ambiguous publication failure %j", async (failure) => {
    const { run, publisher, sleep } = fixture();
    publisher
      .mockReturnValueOnce(success)
      .mockReturnValueOnce({ ...rejected(transient), ...failure });
    await expect(run()).rejects.toThrow();
    expect(publisher).toHaveBeenCalledTimes(2);
    expect(sleep).not.toHaveBeenCalled();
  });

  it.each([
    { ...transient, retryable: false },
    { ...transient, code: "ownership_mismatch" },
    { ...transient, registryType: "pypi" },
    { detail: "package_version_not_found", status: 400 },
  ])("does not retry an unrecognized or permanent error %j", async (problem) => {
    const { run, publisher, sleep } = fixture();
    publisher.mockReturnValueOnce(success).mockReturnValueOnce(rejected(problem));
    await expect(run()).rejects.toThrow(/publish failed/);
    expect(publisher).toHaveBeenCalledTimes(2);
    expect(sleep).not.toHaveBeenCalled();
  });

  it("never publishes when the version stays missing", async () => {
    const { run, request, publisher } = fixture();
    request.mockImplementation(async () => missing());
    await expect(run()).rejects.toThrow(/timed out.*daftari@3.21.0/i);
    expect(publisher).not.toHaveBeenCalled();
    expect(request.mock.calls.length).toBeLessThanOrEqual(61);
  });

  it("shares the wait budget across npm and MCP and respects retryAfterSeconds", async () => {
    const { run, request, publisher, sleep } = fixture();
    request.mockResolvedValueOnce(missing());
    publisher
      .mockReturnValueOnce(success)
      .mockReturnValue(rejected({ ...transient, retryAfterSeconds: 595 }));
    await expect(run()).rejects.toThrow(/timed out.*MCP/i);
    expect(sleep.mock.calls.flat()).toEqual([10_000]);
    expect(publisher).toHaveBeenCalledTimes(2);
  });

  it("runs only in the registry job after npm and publisher verification", () => {
    const workflow = load(readFileSync(".github/workflows/release.yml", "utf8")) as {
      jobs: Record<string, { needs: string; steps: { run?: string }[] }>;
    };
    const registry = workflow.jobs["mcp-registry"];
    expect(registry.needs).toBe("publish");
    const commands = registry.steps.map((s) => s.run).filter(Boolean);
    expect(commands.at(-2)).toContain("sha256sum -c");
    expect(commands.at(-1)).toBe("node scripts/publish-mcp.mjs");
    expect(commands.join("\n")).not.toMatch(
      /npm publish|gh release create|\.\/mcp-publisher publish/,
    );
  });
});
