import { realpathSync } from "node:fs";
import { fileURLToPath } from "node:url";

// Node resolves the module to its real path, while argv can still name the
// npm launcher symlink or a symlinked desktop installation directory.
export function isProcessEntryPoint(moduleUrl: string): boolean {
  const invoked = process.argv[1];
  if (!invoked) return false;
  try {
    return realpathSync(invoked) === realpathSync(fileURLToPath(moduleUrl));
  } catch {
    return false;
  }
}
