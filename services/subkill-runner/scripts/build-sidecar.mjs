// Packages the SubKill sidecar for Tauri.
//
//   node scripts/build-sidecar.mjs            dev:     launcher script that runs this machine's Node
//   node scripts/build-sidecar.mjs --release  release: the official Node binary IS the sidecar
//
// Both modes:
//   1. esbuild bundles src/ -> dist/runner.mjs (playwright-core stays external:
//      it reads its own package files at runtime and can't be single-filed).
//   2. Stages dist-app/ = runner.mjs + node_modules/playwright-core (real files,
//      not pnpm symlinks). tauri.conf.json ships it as the "subkill-runner-app"
//      resource folder; the app passes runner.mjs to the sidecar as argv[1].
// Release additionally downloads the pinned official Node build for this
// platform from nodejs.org, checks it against SHASUMS256.txt, and copies the
// node executable to binaries/subkill-runner-<triple>. (Node SEA was tried
// first; Homebrew's node lacks the SEA fuse, and an official binary needs no fuse.)
import { execFileSync } from "node:child_process"
import { createHash } from "node:crypto"
import { chmodSync, copyFileSync, cpSync, existsSync, mkdirSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs"
import { homedir } from "node:os"
import path from "node:path"
import { fileURLToPath } from "node:url"
import { build } from "esbuild"

/** Node major line shipped in releases. The newest patch of this line is used. */
const NODE_LINE = "v24"

const release = process.argv.includes("--release")
const pkg = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..")
const root = path.resolve(pkg, "../..")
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

// --- resource folder -------------------------------------------------------
const app = path.join(pkg, "dist-app")
rmSync(app, { recursive: true, force: true })
mkdirSync(path.join(app, "node_modules"), { recursive: true })
copyFileSync(out, path.join(app, "runner.mjs"))
writeFileSync(path.join(app, "package.json"), JSON.stringify({ type: "module", private: true }) + "\n")
const pw = realpathSync(path.join(pkg, "node_modules", "playwright-core"))
cpSync(pw, path.join(app, "node_modules", "playwright-core"), { recursive: true, dereference: true })
console.log(`resources -> ${path.relative(root, app)}`)

// --- sidecar executable ------------------------------------------------------
const triple = execFileSync("rustc", ["-vV"], { encoding: "utf8" }).match(/^host: (.+)$/m)?.[1]
if (!triple) throw new Error("could not determine rust host triple")
const win = process.platform === "win32"
const dest = path.resolve(root, "apps/desktop/src-tauri/binaries", `subkill-runner-${triple}${win ? ".exe" : ""}`)
mkdirSync(path.dirname(dest), { recursive: true })

if (!release) {
  if (win) throw new Error("dev launcher is a shell script; on Windows use --release")
  // Prefer the PATH symlink (e.g. /opt/homebrew/bin/node) over process.execPath,
  // which points into a versioned Cellar dir that breaks on `brew upgrade`.
  let node = process.execPath
  try {
    node = execFileSync("/bin/sh", ["-c", "command -v node"], { encoding: "utf8" }).trim() || node
  } catch {}
  const q = (s) => `'${s.replace(/'/g, `'\\''`)}'`
  // The app passes the resource copy of runner.mjs as $1; dev runs the fresh dist build instead.
  writeFileSync(dest, `#!/bin/sh\nexec ${q(node)} ${q(out)}\n`)
  chmodSync(dest, 0o755)
  console.log(`subkill-runner (dev launcher) -> ${path.relative(root, dest)}`)
  process.exit(0)
}

const platform = { darwin: "darwin", linux: "linux", win32: "win" }[process.platform]
const arch = { arm64: "arm64", x64: "x64" }[process.arch]
if (!platform || !arch) throw new Error(`no official Node build for ${process.platform}/${process.arch}`)

const base = `https://nodejs.org/dist/latest-${NODE_LINE}.x`
const sums = await (await fetch(`${base}/SHASUMS256.txt`)).text()
const archiveName = win ? `-${platform}-${arch}.zip` : `-${platform}-${arch}.tar.gz`
const line = sums.split("\n").find((l) => l.trim().endsWith(archiveName) && l.includes(" node-v"))
if (!line) throw new Error(`no ${archiveName} in ${base}/SHASUMS256.txt`)
const [sha, file] = line.trim().split(/\s+/)
const version = file.match(/^node-(v[\d.]+)-/)?.[1] ?? "unknown"

const cache = path.join(homedir(), ".cache", "sovereign", "node")
mkdirSync(cache, { recursive: true })
const archive = path.join(cache, file)
const digest = (p) => createHash("sha256").update(readFileSync(p)).digest("hex")
if (!existsSync(archive) || digest(archive) !== sha) {
  console.log(`downloading ${file}`)
  const res = await fetch(`${base}/${file}`)
  if (!res.ok) throw new Error(`download failed: ${res.status}`)
  writeFileSync(archive, Buffer.from(await res.arrayBuffer()))
}
if (digest(archive) !== sha) throw new Error(`checksum mismatch for ${file}`)

const unpack = path.join(cache, file.replace(/\.(tar\.gz|zip)$/, ""))
if (!existsSync(unpack)) execFileSync("tar", ["-xf", archive, "-C", cache], { stdio: "inherit" })
const nodeBin = win ? path.join(unpack, "node.exe") : path.join(unpack, "bin", "node")
copyFileSync(nodeBin, dest)
chmodSync(dest, 0o755)
// Node's license must travel with the binary.
copyFileSync(path.join(unpack, "LICENSE"), path.join(app, "NODE_LICENSE"))
console.log(`subkill-runner (official Node ${version}, sha256 verified) -> ${path.relative(root, dest)}`)
