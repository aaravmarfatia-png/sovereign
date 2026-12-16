// Makes sure Electron's Chromium binary is downloaded. pnpm skips the download when
// install scripts aren't approved or a package is restored without it.
import { existsSync } from "node:fs"
import { createRequire } from "node:module"
import path from "node:path"
import { spawnSync } from "node:child_process"

const require = createRequire(import.meta.url)
const dir = path.dirname(require.resolve("electron/package.json"))
if (!existsSync(path.join(dir, "path.txt"))) {
  console.log("Downloading Electron (Chromium)…")
  const r = spawnSync(process.execPath, [path.join(dir, "install.js")], { cwd: dir, stdio: "inherit" })
  if (r.status !== 0) process.exit(r.status ?? 1)
}
