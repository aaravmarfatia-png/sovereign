#!/usr/bin/env node
// One-time: creates the license signing keypair. The PRIVATE key is written
// outside the repo (default ~/.sovereign-license/private.pem, mode 0600) and
// must never be committed. Paste the printed public key into
// apps/desktop/src-tauri/src/license.rs (PUBLIC_KEY_HEX).
//
//   node tools/license/keygen.mjs [--dir ~/.sovereign-license] [--force]
import { generateKeyPairSync } from "node:crypto"
import { existsSync, mkdirSync, writeFileSync } from "node:fs"
import { homedir } from "node:os"
import { join, resolve } from "node:path"

const args = process.argv.slice(2)
const dirArg = args.indexOf("--dir")
const dir = resolve(dirArg >= 0 ? args[dirArg + 1].replace(/^~/, homedir()) : join(homedir(), ".sovereign-license"))
const priv = join(dir, "private.pem")
if (existsSync(priv) && !args.includes("--force")) {
  console.error(`${priv} already exists. Replacing it invalidates every key you have sold; pass --force if you really mean it.`)
  process.exit(1)
}
if (resolve(dir).startsWith(resolve(import.meta.dirname, "../.."))) {
  console.error("refusing to write the private key inside the repository")
  process.exit(1)
}
mkdirSync(dir, { recursive: true, mode: 0o700 })
const { publicKey, privateKey } = generateKeyPairSync("ed25519")
writeFileSync(priv, privateKey.export({ type: "pkcs8", format: "pem" }), { mode: 0o600 })
const raw = publicKey.export({ type: "spki", format: "der" }).subarray(-32)
writeFileSync(join(dir, "public.hex"), raw.toString("hex") + "\n")
console.log(`private key: ${priv}  (back it up offline; never commit it)`)
console.log(`PUBLIC_KEY_HEX = "${raw.toString("hex")}"`)
