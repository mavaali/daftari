// The registry job runs without npm ci. Only invoke the pinned publisher
// after npm exposes the metadata that the MCP registry will verify.
import { spawnSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { setTimeout as delay } from "node:timers/promises";
import { pathToFileURL } from "node:url";

const waitBudgetMs = 10 * 60_000;
const pollMs = 10_000;

function runPublisher(args, timeout) {
  return spawnSync("./mcp-publisher", args, { encoding: "utf8", timeout });
}

// v1.8.1 prefixes the registry's JSON problem with an HTTP status. A 400,
// a 404 in the detail text or a failed transport alone never justifies
// repeating a submission. We need an explicit, retryable npm rejection.
function retryDelay(stderr) {
  const match = /^Error: publish failed: server returned status 400: (\{.*\})\r?$/m.exec(stderr);
  if (!match) return null;
  let problem;
  try {
    problem = JSON.parse(match[1]);
  } catch {
    return null;
  }
  if (
    problem.code !== "package_version_not_found" ||
    problem.registryType !== "npm" ||
    problem.retryable !== true
  )
    return null;
  const seconds = problem.retryAfterSeconds ?? 10;
  if (!Number.isSafeInteger(seconds) || seconds < 0) return null;
  return Math.max(pollMs, seconds * 1000);
}

export async function publishMcp(
  { name, version, mcpName },
  { request = fetch, publisher = runPublisher, sleep = delay, log = console.log } = {},
) {
  const id = `${name}@${version}`;
  const url = `https://registry.npmjs.org/${encodeURIComponent(name)}/${encodeURIComponent(version)}`;
  const deadline = Date.now() + waitBudgetMs;
  const remaining = (service, needed = 0) => {
    const ms = deadline - Date.now();
    if (ms <= needed) {
      throw new Error(
        `Timed out waiting for ${service} to see ${id}. Rerun only the mcp-registry job.`,
      );
    }
    return ms;
  };
  const wait = async (service, ms) => {
    remaining(service, ms);
    log(`${service} cannot see ${id} yet. Retrying in ${ms / 1000}s.`);
    await sleep(ms);
  };

  for (;;) {
    const response = await request(url, {
      signal: AbortSignal.timeout(Math.min(pollMs, remaining("npm"))),
      redirect: "error",
    });
    if (response.status === 404) {
      await response.body?.cancel();
      await wait("npm", pollMs);
      continue;
    }
    if (!response.ok) throw new Error(`npm lookup for ${id} returned HTTP ${response.status}`);
    const pkg = await response.json();
    if (pkg.name !== name || pkg.version !== version || pkg.mcpName !== mcpName) {
      throw new Error(
        `Public npm metadata for ${id} does not match the expected name, version and mcpName`,
      );
    }
    break;
  }

  // Keep the OIDC login out of the npm wait. Never replay a failed login.
  const run = (args) => {
    const result = publisher(args, Math.min(30_000, remaining("MCP")));
    if (result.error) throw result.error;
    if (result.signal) throw new Error(`mcp-publisher ${args[0]} stopped on ${result.signal}`);
    return result;
  };
  const login = run(["login", "github-oidc"]);
  if (login.status !== 0) throw new Error(`mcp-publisher login failed (exit ${login.status})`);
  for (;;) {
    const result = run(["publish"]);
    if (result.status === 0) {
      log(result.stdout.trim() || `Registered ${id} with MCP`);
      return;
    }
    const ms = retryDelay(result.stderr);
    if (ms === null)
      throw new Error(
        result.stderr.trim() || `mcp-publisher publish failed (exit ${result.status})`,
      );
    await wait("MCP", ms);
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  await publishMcp(JSON.parse(readFileSync("package.json", "utf8")));
}
