#!/usr/bin/env node
// Issues one license key after a sale (from the payment processor's order).
//
//   node tools/license/issue.mjs --name "Ada Lovelace" --tier starter|plus|pro [--order ORDER-12345] [--key ~/.sovereign-license/private.pem]
//
// Tiers: starter ($20) library sync + imports · plus ($40) + Life Vault auto-filing · pro ($50) everything
//
// Key format: SOV1-<base64url(JSON payload)>.<base64url(Ed25519 signature over the payload text)>
// The app verifies it offline with the embedded public key. No license server.
import { createPrivateKey, randomUUID, sign } from "node:crypto"
import { readFileSync } from "node:fs"
import { homedir } from "node:os"
import { join } from "node:path"

const args = process.argv.slice(2)
const opt = (name) => {
  const i = args.indexOf(`--${name}`)
  return i >= 0 ? args[i + 1] : undefined
}
const name = opt("name")
if (!name || name.length > 120) {
  console.error('usage: issue.mjs --name "Buyer Name" --tier starter|plus|pro [--order ID] [--key path]')
  process.exit(2)
}
const tier = opt("tier")
if (!["starter", "plus", "pro"].includes(tier)) {
  console.error("--tier must be starter, plus or pro")
  process.exit(2)
}
const keyPath = (opt("key") ?? join(homedir(), ".sovereign-license", "private.pem")).replace(/^~/, homedir())
const key = createPrivateKey(readFileSync(keyPath))
const payload = {
  v: 1,
  product: "sovereign-v1",
  tier,
  id: randomUUID(),
  name,
  order: opt("order") ?? null,
  issued: new Date().toISOString().slice(0, 10),
}
const body = Buffer.from(JSON.stringify(payload)).toString("base64url")
const sig = sign(null, Buffer.from(body), key).toString("base64url")
console.log(`SOV1-${body}.${sig}`)
