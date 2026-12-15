// Builds the native-messaging host and places it where Tauri's externalBin
// expects it (binaries/<name>-<target-triple>). Usage: node build-host.mjs [--release]
import { execFileSync } from "node:child_process";
import { copyFileSync, chmodSync, existsSync, writeFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import path from "node:path";

const release = process.argv.includes("--release");
const tauriDir = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../src-tauri");
const root = path.resolve(tauriDir, "../../..");
const triple = execFileSync("rustc", ["-vV"], { encoding: "utf8" }).match(/^host: (.+)$/m)?.[1];
if (!triple) throw new Error("could not determine rust host triple");
const ext = process.platform === "win32" ? ".exe" : "";

const dest = path.join(tauriDir, "binaries", `sovereign-host-${triple}${ext}`);
// The host is a bin of the same crate whose build script (tauri-build) requires
// every externalBin to exist, so seed a stub before the first build.
if (!existsSync(dest)) writeFileSync(dest, "#!/bin/sh\nexit 1\n", { mode: 0o755 });

execFileSync("cargo", ["build", "--bin", "sovereign-host", ...(release ? ["--release"] : [])], {
  cwd: root,
  stdio: "inherit",
});
const built = path.join(root, "target", release ? "release" : "debug", `sovereign-host${ext}`);
copyFileSync(built, dest);
chmodSync(dest, 0o755);
console.log(`native host -> ${path.relative(root, dest)}`);
