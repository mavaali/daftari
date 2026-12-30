// Use the repository's existing toolchain. Only the host API and Node's
// built-ins are runtime imports. Obsidian loads main.js as CommonJS.
import { execFileSync } from "node:child_process";
import { copyFile, mkdir } from "node:fs/promises";
import { createRequire } from "node:module";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { build } from "esbuild";

const here = fileURLToPath(new URL(".", import.meta.url));
const output = join(here, "dist", "daftari");
const require = createRequire(import.meta.url);
execFileSync(process.execPath, [require.resolve("typescript/bin/tsc"), "-p", here], {
  stdio: "inherit",
});
await mkdir(output, { recursive: true });
await build({
  entryPoints: [join(here, "src/main.cts")],
  outfile: join(output, "main.js"),
  target: "es2022",
  format: "cjs",
  platform: "node",
  bundle: true,
  external: ["obsidian"],
  legalComments: "none",
});
for (const file of ["manifest.json", "styles.css"]) {
  await copyFile(join(here, file), join(output, file));
}
console.log(`Built ${output}`);
