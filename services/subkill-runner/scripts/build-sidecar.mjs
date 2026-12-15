// Dev packaging for the SubKill sidecar:
//   1. esbuild bundles src/ -> dist/runner.mjs (playwright-core stays external:
//      it reads its own package files at runtime and can't be single-filed).
//   2. Writes binaries/subkill-runner-<triple>, a launcher that execs this Node
//      with the bundle. GUI apps on macOS don't inherit the shell PATH, so the
//      Node path is absolute.
// Release packaging (official Node binary as the sidecar + bundle and
// playwright-core as Tauri resources) is a separate TODO.
import { execFileSync } from "node:child_process"
import { chmodSync, writeFileSync } from "node:fs"
import path from "node:path"
import { fileURLToPath } from "node:url"
import { build } from "esbuild"

const pkg = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..")
const out = path.join(pkg, "dist", "runner.mjs")
await build({
  // registry.mjs is only for tests (host auto-detection); the runner bundles its own copy.
  entryPoints: { runner: path.join(pkg, "src", "index.ts"), registry: path.join(pkg, "src", "registry.ts") },
  outdir: path.dirname(out),
  outExtension: { ".js": ".mjs" },
  bundle: true,
  platform: "node",
  format: "esm",
  target: "node22",
  external: ["playwright-core"],
  logLevel: "warning",
})

const triple = execFileSync("rustc", ["-vV"], { encoding: "utf8" }).match(/^host: (.+)$/m)?.[1]
if (!triple) throw new Error("could not determine rust host triple")
if (process.platform === "win32") throw new Error("Windows launcher not implemented yet")
const dest = path.resolve(pkg, "../../apps/desktop/src-tauri/binaries", `subkill-runner-${triple}`)
// Prefer the PATH symlink (e.g. /opt/homebrew/bin/node) over process.execPath,
// which points into a versioned Cellar dir that breaks on `brew upgrade`.
let node = process.execPath
try {
  node = execFileSync("/bin/sh", ["-c", "command -v node"], { encoding: "utf8" }).trim() || node
} catch {}
const q = (s) => `'${s.replace(/'/g, `'\\''`)}'`
writeFileSync(dest, `#!/bin/sh\nexec ${q(node)} ${q(out)} "$@"\n`)
chmodSync(dest, 0o755)
console.log(`subkill-runner -> ${path.relative(path.resolve(pkg, "../.."), dest)}`)
