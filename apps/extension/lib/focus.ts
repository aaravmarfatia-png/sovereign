// Focus Shield (F-04): pure logic shared by the background worker, the
// blocked page and the options page. No chrome.* calls here so it can be
// unit-tested with plain Node (`node --test lib/focus.test.ts`).

export type FocusConfig = {
  enabled: boolean
  /** Bare domains; subdomains are included ("tiktok.com" covers www.tiktok.com). */
  sites: string[]
  /** 0 = Sunday … 6 = Saturday. */
  days: number[]
  /** "HH:MM" 24h local time. start > end means an overnight window. */
  start: string
  end: string
  /** How long a solved challenge unlocks everything. */
  unlockMinutes: number
  /** Characters to type. The PRD minimum is 100. */
  challengeLength: number
}

export const DEFAULT_FOCUS: FocusConfig = {
  enabled: false,
  sites: ["tiktok.com", "instagram.com", "facebook.com", "x.com", "twitter.com", "snapchat.com", "threads.net"],
  days: [1, 2, 3, 4, 5],
  start: "09:00",
  end: "17:00",
  unlockMinutes: 10,
  challengeLength: 100,
}

export const MIN_CHALLENGE = 100
export const MAX_SITES = 200
/** Dynamic rule ids 1000..(1000 + 2*MAX_SITES) belong to Focus Shield. */
export const RULE_ID_BASE = 1000

const HHMM = /^([01]\d|2[0-3]):([0-5]\d)$/

export function minutesOf(hhmm: string): number | null {
  const m = HHMM.exec(hhmm)
  return m ? Number(m[1]) * 60 + Number(m[2]) : null
}

/** Is `now` inside the configured work window? */
export function inSchedule(cfg: FocusConfig, now: Date): boolean {
  const s = minutesOf(cfg.start)
  const e = minutesOf(cfg.end)
  if (s === null || e === null || s === e) return false
  const t = now.getHours() * 60 + now.getMinutes()
  const day = now.getDay()
  if (s < e) return cfg.days.includes(day) && t >= s && t < e
  // Overnight (e.g. 22:00-02:00): the part after midnight belongs to the previous day's window.
  if (t >= s) return cfg.days.includes(day)
  return t < e && cfg.days.includes((day + 6) % 7)
}

export function isActive(cfg: FocusConfig, now: Date, bypassUntil: number | null): boolean {
  if (!cfg.enabled || cfg.sites.length === 0) return false
  if (bypassUntil !== null && now.getTime() < bypassUntil) return false
  return inSchedule(cfg, now)
}

/** "https://www.TikTok.com/foo" -> "tiktok.com"; rejects things that aren't hostnames. */
export function normalizeSite(input: string): string | null {
  let s = input.trim().toLowerCase()
  if (!s) return null
  s = s.replace(/^[a-z]+:\/\//, "").split(/[/?#]/)[0] ?? ""
  s = s.replace(/:\d+$/, "").replace(/^www\./, "").replace(/\.$/, "")
  if (!/^(?=.{1,253}$)([a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z]{2,63}$/.test(s)) return null
  return s
}

/** Validates and cleans a config coming from storage or the options page. */
export function sanitize(raw: Partial<FocusConfig> | undefined): FocusConfig {
  const c = { ...DEFAULT_FOCUS, ...(raw ?? {}) }
  const sites = [...new Set((Array.isArray(c.sites) ? c.sites : []).map(normalizeSite).filter((x): x is string => !!x))]
  return {
    enabled: c.enabled === true,
    sites: sites.slice(0, MAX_SITES),
    days: [...new Set((Array.isArray(c.days) ? c.days : []).filter((d) => Number.isInteger(d) && d >= 0 && d <= 6))].sort(),
    start: minutesOf(c.start) === null ? DEFAULT_FOCUS.start : c.start,
    end: minutesOf(c.end) === null ? DEFAULT_FOCUS.end : c.end,
    unlockMinutes: Math.min(120, Math.max(1, Math.round(Number(c.unlockMinutes) || DEFAULT_FOCUS.unlockMinutes))),
    challengeLength: Math.min(1000, Math.max(MIN_CHALLENGE, Math.round(Number(c.challengeLength) || MIN_CHALLENGE))),
  }
}

/** Minutes of the week covered by the schedule, for comparing two configs. */
function coveredMinutes(cfg: FocusConfig): Set<number> {
  const out = new Set<number>()
  const s = minutesOf(cfg.start)
  const e = minutesOf(cfg.end)
  if (s === null || e === null || s === e) return out
  for (const d of cfg.days) {
    const len = s < e ? e - s : 1440 - s + e
    for (let i = 0; i < len; i++) out.add((d * 1440 + s + i) % (7 * 1440))
  }
  return out
}

/**
 * Would replacing `prev` with `next` make the shield weaker? While the shield
 * is up, weakening changes need a solved challenge; strengthening ones never do.
 */
export function weakens(prev: FocusConfig, next: FocusConfig): boolean {
  if (prev.enabled && !next.enabled) return true
  if (prev.sites.some((s) => !next.sites.includes(s))) return true
  if (next.unlockMinutes > prev.unlockMinutes || next.challengeLength < prev.challengeLength) return true
  if (!prev.enabled) return false
  const a = coveredMinutes(prev)
  const b = coveredMinutes(next)
  for (const m of a) if (!b.has(m)) return true
  return false
}

// Unambiguous characters only (no 0/O, 1/l/I) so the friction is typing, not squinting.
const ALPHABET = "abcdefghijkmnopqrstuvwxyzABCDEFGHJKLMNPQRSTUVWXYZ23456789!@#$%&*+=?"

/** Random challenge string. `rand` must fill the array with uniform random bytes. */
export function makeChallenge(length: number, rand: (a: Uint8Array) => Uint8Array): string {
  const out: string[] = []
  // Rejection sampling avoids modulo bias.
  const limit = 256 - (256 % ALPHABET.length)
  while (out.length < length) {
    for (const b of rand(new Uint8Array(length * 2))) {
      if (b < limit) out.push(ALPHABET[b % ALPHABET.length] ?? "a")
      if (out.length === length) break
    }
  }
  return out.join("")
}

/** Index of the first wrong character, or -1 when `typed` is a correct prefix. */
export function firstMismatch(challenge: string, typed: string): number {
  for (let i = 0; i < typed.length; i++) if (typed[i] !== challenge[i]) return i
  return typed.length > challenge.length ? challenge.length : -1
}

type RuleCondition = {
  requestDomains?: string[]
  regexFilter?: string
  resourceTypes?: string[]
  excludedResourceTypes?: string[]
}
export type DnrRule = {
  id: number
  priority: number
  action: { type: "block" } | { type: "redirect"; redirect: { regexSubstitution: string } }
  condition: RuleCondition
}

const escapeRe = (s: string) => s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")

/** RE2 pattern matching any http(s) URL on `site` or its subdomains. */
export function siteRegex(site: string): string {
  return `^https?://([^/?#@]*\\.)?${escapeRe(site)}(:[0-9]+)?([/?#].*)?$`
}

/**
 * Sites with host permission: top-level navigations are redirected to the
 * bypass page with the original URL in the fragment (`\\0` = whole match).
 * Sites without it are blocked outright (Chrome's own "blocked" page).
 * Every other request type (embeds, XHR, media) from any site is blocked.
 */
export function buildRules(sites: string[], blockedPageUrl: string, redirectable: ReadonlySet<string>): DnrRule[] {
  if (sites.length === 0) return []
  const rules: DnrRule[] = [
    {
      id: RULE_ID_BASE,
      priority: 1,
      action: { type: "block" },
      condition: { requestDomains: sites, excludedResourceTypes: ["main_frame"] },
    },
  ]
  const hard = sites.filter((s) => !redirectable.has(s))
  if (hard.length > 0) {
    rules.push({ id: RULE_ID_BASE + 1, priority: 1, action: { type: "block" }, condition: { requestDomains: hard, resourceTypes: ["main_frame"] } })
  }
  sites
    .filter((s) => redirectable.has(s))
    .forEach((s, i) =>
      rules.push({
        id: RULE_ID_BASE + 2 + i,
        priority: 2,
        action: { type: "redirect", redirect: { regexSubstitution: `${blockedPageUrl}#\\0` } },
        condition: { regexFilter: siteRegex(s), resourceTypes: ["main_frame"] },
      }),
    )
  return rules
}

/** Does `host` fall under one of the blocked sites? */
export function hostBlocked(host: string, sites: string[]): boolean {
  const h = host.toLowerCase().replace(/\.$/, "")
  return sites.some((s) => h === s || h.endsWith(`.${s}`))
}

/** Host-permission patterns a site's redirect rule needs (block rules need none). */
export function originsFor(site: string): string[] {
  return [`https://${site}/*`, `https://*.${site}/*`]
}
