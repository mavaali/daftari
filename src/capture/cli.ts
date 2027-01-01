// src/capture/cli.ts
//
// `daftari capture` — queue an ended Claude Code session and extract claims
// from it. Nothing calls this automatically, and it does not write to a vault:
// the server saves the results as drafts when it next starts (land.ts).

import { existsSync, realpathSync } from "node:fs";
import { basename, resolve } from "node:path";
import { parseArgs } from "node:util";
import { resolveDistillClient } from "../distill/index.js";
import { directoryExists } from "../storage/local.js";
import { isInsideAnyVault, isInsideVault, openCaptureStore } from "./store.js";
import { runCapture } from "./worker.js";

const CAPTURE_USAGE = `daftari capture — extract claims from ended Claude Code sessions.

Usage:
  daftari capture add <session.jsonl> --vault <path> [--dir <path>]
  daftari capture run [--transport <name>] [--dir <path>]

'add' queues a session. 'run' reads the queue and writes the extracted claims to
<dir>/inbox. It does not write to the vault and can run while the vault is open.
The server saves them as drafts in captured/ when it next starts with
DAFTARI_CAPTURE_DIR set to <dir>.

Options:
  --vault <path>      Vault the session belongs to.
  --dir <path>        Capture folder. Default: DAFTARI_CAPTURE_DIR.
  --transport <name>  anthropic (default), openrouter or ollama.
                      DAFTARI_LLM_TRANSPORT sets the default.

The model comes from the vault's 'distill:' config block, and 'max_llm_calls'
there is the most parts of sessions 'run' sends per day. Immediate retries of a
failed request are not counted; a part tried again in a later run is. Session text goes to that model's
provider, or stays on this machine with ollama. Known secret formats are removed
first; a secret in an unknown format is not.

Exit codes: 0 done, 1 some sessions failed or are waiting, 2 usage error.
`;

function usageError(message: string): number {
  process.stderr.write(`daftari capture: ${message}\n\n${CAPTURE_USAGE}`);
  return 2;
}

export async function runCaptureCli(argv: string[]): Promise<number> {
  let parsed: ReturnType<typeof parseCaptureArgs>;
  try {
    parsed = parseCaptureArgs(argv);
  } catch (e) {
    return usageError(e instanceof Error ? e.message : String(e));
  }
  const { values, positionals } = parsed;
  if (values.help) {
    process.stdout.write(CAPTURE_USAGE);
    return 0;
  }
  const [command, file, ...extra] = positionals;
  if (command !== "add" && command !== "run") return usageError("expected 'add' or 'run'");
  if (extra.length > 0 || (command === "run" && file !== undefined)) {
    return usageError("too many arguments");
  }
  const dir = values.dir ?? process.env.DAFTARI_CAPTURE_DIR;
  if (!dir) return usageError("set --dir or DAFTARI_CAPTURE_DIR");
  const inVault = "the capture folder must not be inside a vault";
  if (isInsideAnyVault(dir)) return usageError(inVault);

  try {
    if (command === "add") {
      if (file === undefined || values.vault === undefined) {
        return usageError("'add' needs a session file and --vault");
      }
      if (!existsSync(file)) return usageError(`session file not found: ${file}`);
      if (!(await directoryExists(values.vault))) {
        return usageError(`vault directory not found: ${values.vault}`);
      }
      if (isInsideVault(dir, values.vault)) {
        return usageError(inVault);
      }
      openCaptureStore(resolve(dir)).enqueue({
        // Claude Code names a transcript after its session id.
        session_id: basename(file, ".jsonl"),
        transcript_path: realpathSync(file),
        vault: realpathSync(values.vault),
        queued_at: new Date().toISOString(),
      });
      process.stdout.write("queued\n");
      return 0;
    }

    const status = await runCapture(openCaptureStore(resolve(dir)), {
      resolveClient: (vault) => resolveDistillClient(vault, values.transport),
    });
    if (status === null) {
      process.stdout.write("another capture run is in progress\n");
      return 0;
    }
    for (const s of status.sessions) {
      const why = s.reason !== undefined ? ` (${s.reason})` : "";
      const hidden = s.redacted > 0 ? `, ${s.redacted} secret(s) removed` : "";
      process.stdout.write(`${s.session_id}: ${s.outcome}, ${s.claims} claim(s)${hidden}${why}\n`);
    }
    if (status.rejected > 0) {
      process.stdout.write(`${status.rejected} unreadable queue file(s) moved to rejected/\n`);
    }
    if (status.sessions.length === 0) process.stdout.write("nothing to capture\n");
    const clean = status.rejected === 0 && status.sessions.every((s) => s.outcome === "captured");
    return clean ? 0 : 1;
  } catch (e) {
    process.stderr.write(`daftari capture: ${e instanceof Error ? e.message : String(e)}\n`);
    return 1;
  }
}

function parseCaptureArgs(argv: string[]) {
  return parseArgs({
    args: argv,
    allowPositionals: true,
    options: {
      vault: { type: "string" },
      dir: { type: "string" },
      transport: { type: "string" },
      help: { type: "boolean", short: "h" },
    },
  });
}
