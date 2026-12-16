// Focus Shield controller, run in the background worker. It owns the
// declarativeNetRequest rules and the bypass challenge. Config and state live
// in chrome.storage.local (never `sync`, which goes through Google's servers).

import {
  buildRules,
  DEFAULT_FOCUS,
  hostBlocked,
  isActive,
  makeChallenge,
  originsFor,
  RULE_ID_BASE,
  MAX_SITES,
  sanitize,
  weakens,
  type FocusConfig,
} from "./focus"

export const BLOCKED_PAGE = "tabs/blocked.html"
const TICK = "focus-tick"
const BYPASS_END = "focus-bypass-end"

export type FocusState = {
  config: FocusConfig
  active: boolean
  bypassUntil: number | null
  /** Sites whose redirect-to-challenge works (host permission granted). */
  redirectable: string[]
}

export type FocusOp =
  | { op: "state" }
  | { op: "challenge" }
  | { op: "solve"; typed: string }
  | { op: "save"; config: FocusConfig }
export type FocusRequest = FocusOp & { kind: "sov-focus" }

export type FocusResponse =
  | { ok: true; state: FocusState; challenge?: string }
  | { ok: false; error: string; state?: FocusState }

async function loadConfig(): Promise<FocusConfig> {
  const r = await chrome.storage.local.get("focus")
  return sanitize((r.focus as Partial<FocusConfig> | undefined) ?? DEFAULT_FOCUS)
}

async function loadBypass(): Promise<number | null> {
  const r = await chrome.storage.local.get("focusBypassUntil")
  const v = r.focusBypassUntil
  return typeof v === "number" && v > Date.now() ? v : null
}

async function redirectableSites(sites: string[]): Promise<Set<string>> {
  const out = new Set<string>()
  for (const s of sites) {
    if (await chrome.permissions.contains({ origins: originsFor(s) })) out.add(s)
  }
  return out
}

async function state(): Promise<FocusState> {
  const config = await loadConfig()
  const bypassUntil = await loadBypass()
  const redirectable = await redirectableSites(config.sites)
  return { config, bypassUntil, active: isActive(config, new Date(), bypassUntil), redirectable: [...redirectable] }
}

let lastActive: boolean | null = null

/** Recomputes and installs the rules. Idempotent; safe to call often. */
export async function apply(): Promise<FocusState> {
  const s = await state()
  const blockedUrl = chrome.runtime.getURL(BLOCKED_PAGE)
  const rules = s.active ? buildRules(s.config.sites, blockedUrl, new Set(s.redirectable)) : []
  const existing = await chrome.declarativeNetRequest.getDynamicRules()
  const ours = existing.map((r) => r.id).filter((id) => id >= RULE_ID_BASE && id < RULE_ID_BASE + 2 + MAX_SITES)
  await chrome.declarativeNetRequest.updateDynamicRules({
    removeRuleIds: ours,
    addRules: rules as chrome.declarativeNetRequest.Rule[],
  })
  // Shield just came up: send tabs already open on blocked sites to the challenge page.
  if (s.active && lastActive !== true && s.redirectable.length > 0) {
    const tabs = await chrome.tabs.query({ url: s.redirectable.flatMap(originsFor) })
    for (const t of tabs) {
      if (t.id === undefined || !t.url) continue
      try {
        if (hostBlocked(new URL(t.url).hostname, s.config.sites)) {
          await chrome.tabs.update(t.id, { url: `${blockedUrl}#${t.url}` })
        }
      } catch {
        // tab closed meanwhile or URL unparsable
      }
    }
  }
  lastActive = s.active
  return s
}

async function newChallenge(): Promise<string> {
  const cfg = await loadConfig()
  const c = makeChallenge(cfg.challengeLength, (a) => crypto.getRandomValues(a))
  // Session storage: kept in memory only, never readable by content scripts.
  await chrome.storage.session.set({ focusChallenge: c })
  return c
}

async function solve(typed: string): Promise<FocusResponse> {
  const r = await chrome.storage.session.get("focusChallenge")
  const challenge = r.focusChallenge as string | undefined
  // One attempt per challenge string: a fresh one is issued either way.
  await chrome.storage.session.remove("focusChallenge")
  if (!challenge || typed !== challenge) return { ok: false, error: "that doesn't match; here is a new string", state: await state() }
  const cfg = await loadConfig()
  const until = Date.now() + cfg.unlockMinutes * 60_000
  await chrome.storage.local.set({ focusBypassUntil: until })
  await chrome.alarms.create(BYPASS_END, { when: until + 500 })
  return { ok: true, state: await apply() }
}

async function save(next: FocusConfig): Promise<FocusResponse> {
  const prev = await loadConfig()
  const clean = sanitize(next)
  const s = await state()
  if (s.active && weakens(prev, clean)) {
    return { ok: false, error: "the shield is up: solve the challenge before loosening it", state: s }
  }
  await chrome.storage.local.set({ focus: clean })
  return { ok: true, state: await apply() }
}

async function handle(msg: FocusRequest): Promise<FocusResponse> {
  switch (msg.op) {
    case "state": return { ok: true, state: await state() }
    case "challenge": return { ok: true, state: await state(), challenge: await newChallenge() }
    case "solve": return solve(String(msg.typed ?? ""))
    case "save": return save(msg.config)
  }
}

export function installFocusShield() {
  const extensionOrigin = chrome.runtime.getURL("")
  chrome.runtime.onMessage.addListener((raw: unknown, sender, sendResponse) => {
    const msg = raw as Partial<FocusRequest> | null
    if (msg?.kind !== "sov-focus") return
    // Only our own pages (popup, options, blocked page); never content scripts or web pages.
    if (sender.id !== chrome.runtime.id || !sender.url?.startsWith(extensionOrigin)) {
      sendResponse({ ok: false, error: "forbidden" } satisfies FocusResponse)
      return
    }
    handle(msg as FocusRequest).then(sendResponse, (e) => sendResponse({ ok: false, error: String(e) }))
    return true
  })

  chrome.alarms.onAlarm.addListener((a) => {
    if (a.name === TICK || a.name === BYPASS_END) void apply()
  })
  const boot = () => {
    void chrome.alarms.create(TICK, { periodInMinutes: 1 })
    void apply()
  }
  chrome.runtime.onStartup.addListener(boot)
  chrome.runtime.onInstalled.addListener(boot)
  chrome.permissions.onAdded.addListener(() => void apply())
  chrome.permissions.onRemoved.addListener(() => void apply())
  // Worker restarts (MV3 evicts idle workers) re-sync too.
  void apply()
}

/** Page-side helper. */
export function focusCall(req: FocusOp): Promise<FocusResponse> {
  return chrome.runtime.sendMessage({ kind: "sov-focus", ...req })
}
