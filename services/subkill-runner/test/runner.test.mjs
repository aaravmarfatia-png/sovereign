// End-to-end: real runner process + real Chrome (headless) against the local
// dark-pattern portal. Requires `pnpm build:sidecar` first.
import { spawn } from "node:child_process"
import { existsSync, mkdtempSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import path from "node:path"
import { after, before, test } from "node:test"
import assert from "node:assert/strict"
import { fileURLToPath } from "node:url"

import { startPortal } from "./fixture-portal.mjs"

const DIST = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../dist/runner.mjs")
// SUBKILL_NODE / SUBKILL_SCRIPT run the suite against the packaged sidecar:
//   SUBKILL_NODE=../../apps/desktop/src-tauri/binaries/subkill-runner-<triple> SUBKILL_SCRIPT=dist-app/runner.mjs pnpm test
const NODE = process.env.SUBKILL_NODE ?? process.execPath
const RUNNER = process.env.SUBKILL_SCRIPT ? path.resolve(process.env.SUBKILL_SCRIPT) : DIST
let portal, tmp

before(async () => {
  portal = await startPortal()
  tmp = mkdtempSync(path.join(tmpdir(), "subkill-"))
})
after(() => {
  portal.close()
  rmSync(tmp, { recursive: true, force: true })
})

function runJob(job) {
  return new Promise((resolve, reject) => {
    const child = spawn(NODE, [RUNNER], { stdio: ["pipe", "pipe", "pipe"] })
    let out = ""
    let err = ""
    child.stdout.on("data", (d) => (out += d))
    child.stderr.on("data", (d) => (err += d))
    child.on("error", reject)
    child.on("close", (code) => {
      const events = out.trim().split("\n").filter(Boolean).map((l) => JSON.parse(l)) // throws on stray stdout
      resolve({ code, events, err, last: events.at(-1) })
    })
    child.stdin.end(JSON.stringify(job))
  })
}

let n = 0
const job = (variant, extra = {}) => {
  n++
  return {
    job_id: n,
    login_url: `${portal.origin}/${variant}/login`,
    billing_url: null,
    username: "me@example.com",
    password: "hunter2",
    headed: false,
    dry_run: false,
    profile_dir: path.join(tmp, `profile-${n}`),
    evidence_path: path.join(tmp, `evidence-${n}.png`),
    timeout_ms: 90_000,
    ...extra,
  }
}
const resetState = () => {
  portal.state.decoys.length = 0
  portal.state.cancelled = false
}

test("dry run finds the cancel control and clicks nothing", async () => {
  resetState()
  const r = await runJob(job("std", { dry_run: true }))
  assert.equal(r.last.event, "done", r.err)
  assert.equal(r.last.status, "dry_run_ok")
  assert.match(r.last.detail, /Cancel membership/)
  assert.equal(portal.state.cancelled, false)
  assert.deepEqual(portal.state.decoys, [])
})

test("full dark-pattern flow cancels without touching a decoy", async () => {
  resetState()
  const j = job("std")
  const r = await runJob(j)
  assert.equal(r.last.event, "done", JSON.stringify(r.events))
  assert.equal(r.last.status, "cancelled")
  assert.equal(portal.state.cancelled, true)
  assert.deepEqual(portal.state.decoys, [])
  assert.ok(existsSync(j.evidence_path), "evidence screenshot written")
  const clicks = r.events.filter((e) => e.step === "click").map((e) => e.detail)
  assert.deepEqual(clicks, ["Cancel membership", "Continue to cancel", "No thanks", "Continue", "Yes, cancel my membership"])
  assert.ok(!JSON.stringify(r.events).includes("hunter2"), "password never echoed")
})

test("2FA ends as needs_user when headless", async () => {
  resetState()
  const r = await runJob(job("twofa"))
  assert.equal(r.last.event, "needs_user")
  assert.match(r.last.reason, /two-factor/)
  assert.equal(r.code, 0)
})

test("no confirmation page is never reported as success", async () => {
  resetState()
  const r = await runJob(job("noconfirm"))
  assert.equal(r.last.event, "needs_user", JSON.stringify(r.events))
  assert.deepEqual(portal.state.decoys, [])
})

test("conditional 'will end on … if you cancel' text is not a confirmation", async () => {
  resetState()
  const r = await runJob(job("trap"))
  assert.notEqual(r.last.status, "cancelled", JSON.stringify(r.events))
  assert.equal(r.last.event, "needs_user")
  assert.match(r.last.reason, /loops back/)
  assert.equal(r.events.filter((e) => e.step === "click").length, 2, "stops on the first repeat")
  assert.deepEqual(portal.state.decoys, [])
})

test("wrong password fails cleanly", async () => {
  resetState()
  const r = await runJob(job("std", { password: "nope" }))
  assert.equal(r.last.event, "failed")
  assert.match(r.last.error, /login failed/)
  assert.equal(r.code, 1)
})

test("malformed job is rejected before launching a browser", async () => {
  const r = await runJob({ login_url: "ftp://x" })
  assert.equal(r.last.event, "failed")
  assert.equal(r.code, 2)
})

// --- site scripts (registry) ---

test("generic flow cannot find a cancel control labelled only 'Cancel online'", async () => {
  resetState()
  const r = await runJob(job("nyt", { script_id: "generic" }))
  assert.equal(r.last.event, "needs_user", JSON.stringify(r.events))
  assert.match(r.last.reason, /billing or subscription page/)
  assert.equal(portal.state.cancelled, false)
})

test("nyt script cancels through 'Cancel online' without touching a decoy", async () => {
  resetState()
  const j = job("nyt", { script_id: "nyt" })
  const r = await runJob(j)
  assert.equal(r.last.event, "done", JSON.stringify(r.events))
  assert.equal(r.last.status, "cancelled")
  assert.equal(portal.state.cancelled, true)
  assert.deepEqual(portal.state.decoys, [])
  assert.ok(r.events.some((e) => e.step === "script" && e.detail === "nyt"))
  assert.equal(r.events.filter((e) => e.step === "click")[0].detail, "Cancel online")
})

test("nyt script dry run clicks nothing", async () => {
  resetState()
  const r = await runJob(job("nyt", { script_id: "nyt", dry_run: true }))
  assert.equal(r.last.status, "dry_run_ok", JSON.stringify(r.events))
  assert.match(r.last.detail, /Cancel online/)
  assert.equal(portal.state.cancelled, false)
})

test("nyt script reports phone-only cancellation as needs_user", async () => {
  resetState()
  const r = await runJob(job("nytphone", { script_id: "nyt" }))
  assert.equal(r.last.event, "needs_user", JSON.stringify(r.events))
  assert.match(r.last.reason, /phone or chat/)
  assert.deepEqual(portal.state.decoys, [])
})

test("no script_id falls back to the generic flow for an unknown host", async () => {
  resetState()
  const r = await runJob(job("std", { script_id: null }))
  assert.equal(r.last.status, "cancelled", JSON.stringify(r.events))
  assert.ok(r.events.some((e) => e.step === "script" && e.detail === "generic"))
})

test("unknown script_id fails instead of silently running the generic flow", async () => {
  resetState()
  const r = await runJob(job("std", { script_id: "nope" }))
  assert.equal(r.last.event, "failed")
  assert.match(r.last.error, /unknown script_id/)
  assert.equal(portal.state.cancelled, false)
})

test("registry picks nyt from the login host, and only then", async () => {
  const { pickScript } = await import(path.resolve(path.dirname(DIST), "registry.mjs"))
  assert.equal(pickScript(null, "https://myaccount.nytimes.com/auth/login").id, "nyt")
  assert.equal(pickScript("generic", "https://www.nytimes.com/").id, "nyt")
  assert.equal(pickScript(null, "https://nytimes.com.evil.example/login").id, "generic")
  assert.equal(pickScript(null, "https://notnytimes.com/login").id, "generic")
  assert.throws(() => pickScript("nope", "https://example.com/"), /unknown script_id/)
})
