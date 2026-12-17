// Collects the native pieces the packaged browser ships next to its code, in the layout
// locateBinaries() (src/main/core.ts) expects under the app's resources folder:
//
//   staging/bin/sovereign-core[.exe]        Rust core (cargo build --release --bin sovereign-core)
//   staging/bin/subkill-runner[.exe]        official Node binary (subkill-runner build:sidecar --release)
//   staging/subkill-runner-app/runner.mjs   SubKill runner + playwright-core
//
// electron-builder.yml copies staging/ into the app's resources.
import { execFileSync } from "node:child_process"
import { chmodSync, copyFileSync, cpSync, existsSync, mkdirSync, openSync, readSync, closeSync, rmSync } from "node:fs"
import path from "node:path"
import { fileURLToPath } from "node:url"

const here = path.dirname(fileURLToPath(import.meta.url))
const repo = path.resolve(here, "../..")
const exe = process.platform === "win32" ? ".exe" : ""
const out = path.join(here, "staging")

const fail = (msg) => {
  console.error(`stage: ${msg}`)
  process.exit(1)
}

const triple = execFileSync("rustc", ["-vV"], { encoding: "utf8" }).match(/^host: (.+)$/m)?.[1]
if (!triple) fail("could not determine the rust host triple")

const core = path.join(repo, "target/release", `sovereign-core${exe}`)
const runner = path.join(repo, "apps/desktop/src-tauri/binaries", `subkill-runner-${triple}${exe}`)
const runnerApp = path.join(repo, "services/subkill-runner/dist-app")

if (!existsSync(core)) fail(`${path.relative(repo, core)} is missing. Run \`pnpm core:build:release\`.`)
if (!existsSync(runner) || !existsSync(path.join(runnerApp, "runner.mjs")))
  fail("SubKill runner not built. Run `pnpm --filter @sovereign/subkill-runner build:sidecar --release`.")

// The dev sidecar is a shell script pointing into this checkout; it would break on any other machine.
const head = Buffer.alloc(2)
const fd = openSync(runner, "r")
readSync(fd, head, 0, 2, 0)
closeSync(fd)
if (head.toString() === "#!") fail("the SubKill runner is the dev launcher script. Rebuild it with `build:sidecar --release`.")

rmSync(out, { recursive: true, force: true })
mkdirSync(path.join(out, "bin"), { recursive: true })
copyFileSync(core, path.join(out, "bin", `sovereign-core${exe}`))
copyFileSync(runner, path.join(out, "bin", `subkill-runner${exe}`))
chmodSync(path.join(out, "bin", `sovereign-core${exe}`), 0o755)
chmodSync(path.join(out, "bin", `subkill-runner${exe}`), 0o755)
cpSync(runnerApp, path.join(out, "subkill-runner-app"), { recursive: true, dereference: true })
console.log(`staged sovereign-core, subkill-runner and subkill-runner-app (${triple}) -> apps/browser/staging`)
