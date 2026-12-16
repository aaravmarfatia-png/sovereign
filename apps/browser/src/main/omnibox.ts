// What the address bar does with what you typed. Pure, so it's unit-tested.

import { SEARCH_URL, type SearchEngine } from "./store.ts"

const SCHEME = /^[a-z][a-z0-9+.-]*:/i
const ALLOWED = /^(https?|sovereign|file|about):/i
const HOSTLIKE = /^(localhost|\[[0-9a-f:]+\]|(\d{1,3}\.){3}\d{1,3}|([a-z0-9-]+\.)+[a-z]{2,63})(:\d{1,5})?([/?#].*)?$/i

/** Turns address-bar input into a URL to load: a URL as typed, a bare host, or a search. */
export function resolveInput(input: string, engine: SearchEngine): string {
  const text = input.trim()
  if (!text) return "sovereign://app/newtab.html"
  if (SCHEME.test(text) && !/^[a-z0-9-]+\.[a-z]/i.test(text.split(":")[0] ?? "")) {
    // Has a scheme. Only load the ones a browser should navigate to.
    if (ALLOWED.test(text)) return text
    if (/^localhost:\d/i.test(text)) return `http://${text}`
    return SEARCH_URL[engine] + encodeURIComponent(text)
  }
  if (!/\s/.test(text) && HOSTLIKE.test(text)) {
    const local = /^(localhost|(\d{1,3}\.){3}\d{1,3}|\[)/i.test(text)
    return `${local ? "http" : "https"}://${text}`
  }
  return SEARCH_URL[engine] + encodeURIComponent(text)
}

/** Search query in a Google/Bing results URL, else null. */
export function searchQuery(url: string): { engine: "google" | "bing"; q: string } | null {
  try {
    const u = new URL(url)
    const q = u.searchParams.get("q")?.trim()
    if (!q || u.pathname !== "/search") return null
    if (u.hostname === "www.google.com") return { engine: "google", q }
    if (u.hostname === "www.bing.com") return { engine: "bing", q }
  } catch {
    // not a URL
  }
  return null
}

/** Same rule as truth_lens.rs: a host is trusted if it or a parent domain is. */
export function isTrustedHost(host: string, trusted: ReadonlySet<string>): boolean {
  let h = host.toLowerCase().replace(/\.$/, "")
  if (h.startsWith("www.")) h = h.slice(4)
  for (;;) {
    if (trusted.has(h)) return true
    const dot = h.indexOf(".")
    if (dot < 0) return false
    h = h.slice(dot + 1)
    if (!h.includes(".")) return false
  }
}

/** Registrable-ish host for matching a page to a tracked subscription ("www.nytimes.com" -> "nytimes.com"). */
export function siteOf(url: string): string | null {
  try {
    const h = new URL(url).hostname.toLowerCase()
    const parts = h.split(".")
    if (parts.length <= 2) return h
    const two = parts.slice(-2).join(".")
    // co.uk, com.au and friends
    return /^(co|com|org|net|gov|ac)\.[a-z]{2}$/.test(two) ? parts.slice(-3).join(".") : two
  } catch {
    return null
  }
}
