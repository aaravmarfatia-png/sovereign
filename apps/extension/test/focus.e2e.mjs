// End-to-end check of Focus Shield in a real Chromium with the built extension.
// Run: pnpm build && pnpm test:e2e   (uses Playwright's Chromium; no network needed)
import assert from "node:assert/strict"
import { cpSync, existsSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { homedir, tmpdir } from "node:os"
import { join, resolve } from "node:path"
import { test } from "node:test"

import { chromium } from "playwright-core"

const EXT = resolve(import.meta.dirname, "../build/chrome-mv3-prod")
// Branded Chrome ignores --load-extension, so use a Chromium build: $CHROMIUM_PATH,
// or the newest one in Playwright's cache, or Playwright's own default.
function chromiumPath() {
  if (process.env.CHROMIUM_PATH) return process.env.CHROMIUM_PATH
  const cache = process.platform === "darwin" ? join(homedir(), "Library/Caches/ms-playwright") : join(homedir(), ".cache/ms-playwright")
  if (!existsSync(cache)) return undefined
  const dirs = readdirSync(cache).filter((d) => /^chromium-\d+$/.test(d)).sort((a, b) => Number(b.split("-")[1]) - Number(a.split("-")[1]))
  for (const d of dirs) {
    const candidates = [
      "chrome-mac-arm64/Google Chrome for Testing.app/Contents/MacOS/Google Chrome for Testing",
      "chrome-mac/Chromium.app/Contents/MacOS/Chromium",
      "chrome-linux64/chrome",
      "chrome-linux/chrome",
    ].map((c) => join(cache, d, c))
    const hit = candidates.find(existsSync)
    if (hit) return hit
  }
  return undefined
}

const allDay = { enabled: true, sites: ["example.org"], days: [0, 1, 2, 3, 4, 5, 6], start: "00:00", end: "23:59", unlockMinutes: 5, challengeLength: 100 }

test("focus shield blocks, refuses loosening, unlocks after the typed challenge", async (t) => {
  const profile = mkdtempSync(join(tmpdir(), "sov-focus-"))
  const ctx = await chromium.launchPersistentContext(profile, {
    executablePath: chromiumPath(),
    headless: true, // Chromium's new headless mode runs extensions
    args: [`--disable-extensions-except=${EXT}`, `--load-extension=${EXT}`],
  })
  t.after(async () => {
    await ctx.close()
    rmSync(profile, { recursive: true, force: true })
  })
  const sw = ctx.serviceWorkers()[0] ?? (await ctx.waitForEvent("serviceworker"))
  const id = new URL(sw.url()).host

  // Configure through the real message path from an extension page.
  const opts = await ctx.newPage()
  await opts.goto(`chrome-extension://${id}/options.html`)
  const send = (msg) => opts.evaluate((m) => chrome.runtime.sendMessage({ kind: "sov-focus", ...m }), msg)
  const saved = await send({ op: "save", config: allDay })
  assert.equal(saved.ok, true, JSON.stringify(saved))
  assert.equal(saved.state.active, true)

  const rules = await sw.evaluate(() => chrome.declarativeNetRequest.getDynamicRules())
  assert.ok(rules.length >= 2, JSON.stringify(rules))

  // No host permission granted in this profile -> hard block.
  const page = await ctx.newPage()
  await assert.rejects(page.goto("https://example.org/"), /ERR_BLOCKED_BY_CLIENT/)
  await assert.rejects(page.goto("https://sub.example.org/x"), /ERR_BLOCKED_BY_CLIENT/)

  // Loosening while up is refused.
  const off = await send({ op: "save", config: { ...allDay, enabled: false } })
  assert.equal(off.ok, false)
  assert.match(off.error, /solve the challenge/)

  // A content-script-style sender (a web page) cannot talk to the shield at all:
  // web pages have no chrome.runtime.sendMessage to this extension, so nothing to test there.

  // Wrong answer burns the string.
  const blocked = await ctx.newPage()
  await blocked.goto(`chrome-extension://${id}/tabs/blocked.html#https://example.org/`)
  const challengeEl = blocked.getByLabel("challenge")
  await challengeEl.waitFor()
  await blocked.waitForFunction(() => (document.querySelector("[aria-label=challenge]")?.textContent ?? "").length === 100)
  const first = await challengeEl.textContent()
  const wrong = await send({ op: "solve", typed: "nope" })
  assert.equal(wrong.ok, false)

  // Paste is refused by the page.
  await blocked.reload()
  await blocked.waitForFunction(() => (document.querySelector("[aria-label=challenge]")?.textContent ?? "").length === 100)
  const challenge = await blocked.getByLabel("challenge").textContent()
  assert.notEqual(challenge, first)
  const box = blocked.locator("textarea")
  await box.focus()
  await blocked.evaluate((txt) => {
    const dt = new DataTransfer()
    dt.setData("text/plain", txt)
    document.querySelector("textarea")?.dispatchEvent(new ClipboardEvent("paste", { clipboardData: dt, bubbles: true, cancelable: true }))
  }, challenge)
  assert.equal(await box.inputValue(), "")

  // Typing it character by character unlocks and sends us on (the request then
  // fails offline or loads; either way it is no longer blocked by us).
  await box.pressSequentially(challenge, { delay: 0 })
  await box.press("Enter")
  // (the blocked page's own URL contains example.org in its fragment, so anchor the match)
  await blocked.waitForURL((u) => u.protocol.startsWith("http") && u.hostname === "example.org", { timeout: 15_000 }).catch(() => {})
  await blocked.waitForTimeout(200)
  const after = await sw.evaluate(() => chrome.declarativeNetRequest.getDynamicRules())
  assert.equal(after.length, 0, "rules removed during unlock")
  const st = await send({ op: "state" })
  assert.equal(st.state.active, false)
  assert.ok(st.state.bypassUntil > Date.now())

  // While unlocked, loosening is allowed.
  const off2 = await send({ op: "save", config: { ...allDay, enabled: false } })
  assert.equal(off2.ok, true)
})

test("with host permission, a blocked navigation lands on the challenge page with the original URL", async (t) => {
  // Same build with example.org pre-granted (in the store build the user grants it from the options page).
  const ext = mkdtempSync(join(tmpdir(), "sov-ext-"))
  cpSync(EXT, ext, { recursive: true })
  const manifestPath = join(ext, "manifest.json")
  const manifest = JSON.parse(readFileSync(manifestPath, "utf8"))
  manifest.host_permissions = [...(manifest.host_permissions ?? []), "https://example.org/*", "https://*.example.org/*"]
  writeFileSync(manifestPath, JSON.stringify(manifest))

  const profile = mkdtempSync(join(tmpdir(), "sov-focus-"))
  const ctx = await chromium.launchPersistentContext(profile, {
    executablePath: chromiumPath(),
    headless: true,
    args: [`--disable-extensions-except=${ext}`, `--load-extension=${ext}`],
  })
  t.after(async () => {
    await ctx.close()
    rmSync(profile, { recursive: true, force: true })
    rmSync(ext, { recursive: true, force: true })
  })
  const sw = ctx.serviceWorkers()[0] ?? (await ctx.waitForEvent("serviceworker"))
  const id = new URL(sw.url()).host
  const opts = await ctx.newPage()
  await opts.goto(`chrome-extension://${id}/options.html`)
  const saved = await opts.evaluate((c) => chrome.runtime.sendMessage({ kind: "sov-focus", op: "save", config: c }), allDay)
  assert.equal(saved.ok, true, JSON.stringify(saved))
  assert.deepEqual(saved.state.redirectable, ["example.org"])

  const page = await ctx.newPage()
  await page.goto("https://www.example.org/some/path?q=1").catch(() => {})
  await page.waitForURL(/^chrome-extension:/, { timeout: 10_000 })
  assert.equal(page.url(), `chrome-extension://${id}/tabs/blocked.html#https://www.example.org/some/path?q=1`)
  await page.getByText("www.example.org is blocked during focus hours.").waitFor()
})
