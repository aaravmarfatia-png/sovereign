// (a) Auto-index: when you read a page on a trusted domain, its text goes into
// the local index. Runs from the background worker via scripting.executeScript,
// only on origins you granted from the popup, never in incognito, never on
// pages with a password field.

import { isTrusted } from "./domains"
import { DEFAULT_SETTINGS, originFor, type Settings } from "./protocol"

const DWELL_MS = 4000 // skip bounces: only index pages you stayed on
const MIN_TEXT = 200
const SKIP_PATH = /\/(login|log-in|signin|sign-in|signup|register|account|settings|checkout|cart|auth|oauth)\b/i

type Deps = {
  trustedDomains: () => Promise<ReadonlySet<string>>
  index: (page: { url: string; title: string; text: string }) => Promise<string | null>
}

const timers = new Map<number, ReturnType<typeof setTimeout>>()

/** Runs inside the page; must be self-contained (serialized by Chrome). */
function extract(minText: number) {
  if (document.querySelector('input[type="password"]')) return null
  const root =
    document.querySelector("article, main, [role=main], #mainbar, #content, .content") ?? document.body
  const text = ((root as HTMLElement | null)?.innerText ?? "").trim()
  return text.length < minText ? null : { title: document.title, text: text.slice(0, 200_000) }
}

async function maybeIndex(tabId: number, url: string, deps: Deps) {
  const tab = await chrome.tabs.get(tabId).catch(() => null)
  if (!tab || tab.url !== url || tab.incognito) return // navigated away / closed / private
  const [res] = await chrome.scripting
    .executeScript({ target: { tabId }, func: extract, args: [MIN_TEXT] })
    .catch(() => [])
  const page = res?.result
  if (!page) return
  const outcome = await deps.index({ url, ...page })
  if (outcome === "inserted" || outcome === "updated") {
    const { autoIndexed = 0 } = await chrome.storage.session.get("autoIndexed")
    await chrome.storage.session.set({ autoIndexed: (autoIndexed as number) + 1 })
  }
}

export function installAutoIndex(deps: Deps) {
  chrome.tabs.onUpdated.addListener((tabId, change, tab) => {
    // Fires on full loads (status=complete) and SPA navigations (url change).
    if (change.status !== "complete" && !change.url) return
    const url = tab.url
    if (!url?.startsWith("https://") || tab.incognito) return
    clearTimeout(timers.get(tabId))
    timers.set(
      tabId,
      setTimeout(async () => {
        timers.delete(tabId)
        const { autoIndex } = (await chrome.storage.sync.get(DEFAULT_SETTINGS)) as Settings
        if (!autoIndex) return
        const u = new URL(url)
        if (SKIP_PATH.test(u.pathname)) return
        const trusted = await deps.trustedDomains()
        if (!isTrusted(u.hostname, trusted)) return
        if (!(await chrome.permissions.contains({ origins: [`${u.origin}/*`] }))) return
        await maybeIndex(tabId, url, deps)
      }, DWELL_MS),
    )
  })
  chrome.tabs.onRemoved.addListener((tabId) => {
    clearTimeout(timers.get(tabId))
    timers.delete(tabId)
  })
}

/** Trusted domains whose origin permission hasn't been granted yet. */
export async function ungrantedDomains(domains: readonly string[]): Promise<string[]> {
  const checks = await Promise.all(
    domains.map(async (d) => ((await chrome.permissions.contains({ origins: [originFor(d)] })) ? null : d)),
  )
  return checks.filter((d): d is string => d !== null)
}
