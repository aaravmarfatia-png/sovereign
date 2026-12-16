// Runs electron-builder, then copies the installers to apps/browser/release/.
// The build itself happens in a temp folder: when the checkout lives in an iCloud-synced
// folder (e.g. ~/Documents), iCloud keeps re-adding Finder attributes and codesign fails.
import { spawnSync } from "node:child_process"
import { copyFileSync, mkdirSync, readdirSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import path from "node:path"
import { fileURLToPath } from "node:url"

const here = path.dirname(fileURLToPath(import.meta.url))
const work = path.join(tmpdir(), "sovereign-browser-build")
const release = path.join(here, "release")
rmSync(work, { recursive: true, force: true })

const bin = path.join(here, "node_modules", ".bin", process.platform === "win32" ? "electron-builder.cmd" : "electron-builder")
const r = spawnSync(bin, ["--publish", "never", `-c.directories.output=${work}`, ...process.argv.slice(2)], {
  cwd: here,
  stdio: "inherit",
  shell: process.platform === "win32",
})
if (r.status !== 0) process.exit(r.status ?? 1)

mkdirSync(release, { recursive: true })
const installers = readdirSync(work).filter((f) => /\.(dmg|exe|AppImage|deb)$/.test(f))
if (!installers.length) {
  console.error(`no installers in ${work}`)
  process.exit(1)
}
for (const f of installers) {
  copyFileSync(path.join(work, f), path.join(release, f))
  console.log(`release/${f}`)
}
