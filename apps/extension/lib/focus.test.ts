// Run with: node --test lib/focus.test.ts  (Node 22.18+/23.6+ strips the types natively)
import assert from "node:assert/strict"
import { randomFillSync } from "node:crypto"
import { test } from "node:test"

import {
  buildRules,
  DEFAULT_FOCUS,
  firstMismatch,
  hostBlocked,
  inSchedule,
  isActive,
  makeChallenge,
  normalizeSite,
  sanitize,
  siteRegex,
  weakens,
  type FocusConfig,
} from "./focus.ts"

const cfg = (p: Partial<FocusConfig> = {}): FocusConfig => sanitize({ ...DEFAULT_FOCUS, enabled: true, ...p })
// 2026-12-14 is a Monday.
const at = (day: number, hh: number, mm = 0) => new Date(2026, 11, 13 + day, hh, mm)

test("weekday schedule", () => {
  const c = cfg()
  assert.equal(inSchedule(c, at(1, 9, 0)), true)
  assert.equal(inSchedule(c, at(1, 16, 59)), true)
  assert.equal(inSchedule(c, at(1, 17, 0)), false)
  assert.equal(inSchedule(c, at(1, 8, 59)), false)
  assert.equal(inSchedule(c, at(0, 12)), false) // Sunday
  assert.equal(inSchedule(c, at(6, 12)), false) // Saturday
})

test("overnight window belongs to the day it started", () => {
  const c = cfg({ start: "22:00", end: "02:00", days: [5] }) // Friday night
  assert.equal(inSchedule(c, at(5, 23)), true)
  assert.equal(inSchedule(c, at(6, 1)), true) // Saturday 01:00 is Friday's window
  assert.equal(inSchedule(c, at(6, 23)), false)
  assert.equal(inSchedule(c, at(5, 1)), false) // Thursday wasn't scheduled
})

test("bypass and disabled", () => {
  const now = at(1, 10)
  assert.equal(isActive(cfg(), now, null), true)
  assert.equal(isActive(cfg(), now, now.getTime() + 60_000), false)
  assert.equal(isActive(cfg(), now, now.getTime() - 1), true)
  assert.equal(isActive(cfg({ enabled: false }), now, null), false)
})

test("site normalization", () => {
  assert.equal(normalizeSite("https://www.TikTok.com/@x?y"), "tiktok.com")
  assert.equal(normalizeSite("m.facebook.com"), "m.facebook.com")
  assert.equal(normalizeSite("not a site"), null)
  assert.equal(normalizeSite("localhost"), null)
  assert.deepEqual(sanitize({ sites: ["x.com", "X.com", "bad site"] }).sites, ["x.com"])
})

test("challenge length is never below 100", () => {
  assert.equal(sanitize({ challengeLength: 5 }).challengeLength, 100)
})

test("weakening detection", () => {
  const base = cfg()
  assert.equal(weakens(base, { ...base, enabled: false }), true)
  assert.equal(weakens(base, { ...base, sites: base.sites.slice(1) }), true)
  assert.equal(weakens(base, { ...base, sites: [...base.sites, "reddit.com"] }), false)
  assert.equal(weakens(base, { ...base, end: "16:00" }), true)
  assert.equal(weakens(base, { ...base, end: "18:00" }), false)
  assert.equal(weakens(base, { ...base, days: [1, 2, 3, 4] }), true)
  assert.equal(weakens(base, { ...base, unlockMinutes: 60 }), true)
  assert.equal(weakens({ ...base, enabled: false }, { ...base, enabled: true }), false)
})

test("challenge is random, right length, unambiguous", () => {
  const rand = (a: Uint8Array) => randomFillSync(a)
  const a = makeChallenge(100, rand)
  const b = makeChallenge(100, rand)
  assert.equal(a.length, 100)
  assert.notEqual(a, b)
  assert.doesNotMatch(a, /[0O1lI]/)
})

test("mismatch position", () => {
  assert.equal(firstMismatch("abcdef", "abc"), -1)
  assert.equal(firstMismatch("abcdef", "abX"), 2)
  assert.equal(firstMismatch("abc", "abcd"), 3)
})

test("rules: redirect top-level where permitted, block the rest", () => {
  const page = "chrome-extension://abc/tabs/blocked.html"
  const r = buildRules(["tiktok.com", "x.com"], page, new Set(["tiktok.com"]))
  assert.equal(r.length, 3)
  assert.deepEqual(r[0]?.condition.excludedResourceTypes, ["main_frame"]) // sub-resources, all sites
  assert.deepEqual(r[1]?.condition.requestDomains, ["x.com"]) // no permission: hard block
  assert.equal(r[2]?.action.type, "redirect")
  assert.equal(new Set(r.map((x) => x.id)).size, r.length)
  assert.deepEqual(buildRules([], page, new Set()), [])
})

test("site regex (RE2-compatible subset)", () => {
  const re = new RegExp(siteRegex("x.com"))
  assert.match("https://x.com/home", re)
  assert.match("https://mobile.x.com", re)
  assert.match("http://x.com:8080/?q=1", re)
  assert.doesNotMatch("https://box.com/", re)
  assert.doesNotMatch("https://x.com.evil.net/", re)
  assert.doesNotMatch("https://evil.net/?u=https://x.com/", re)
  assert.equal(hostBlocked("www.tiktok.com", ["tiktok.com"]), true)
  assert.equal(hostBlocked("nottiktok.com", ["tiktok.com"]), false)
})
