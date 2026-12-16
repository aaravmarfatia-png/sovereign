// Per-engine DOM adapters. Search engines change their markup often, so every
// selector lives here, each with fallbacks; nothing else touches their DOM.

export type OrganicResult = { container: HTMLElement; url: URL }

export interface Engine {
  readonly id: "google" | "bing"
  query(): string | null
  /** Element our panel is inserted before. */
  anchor(): Element | null
  /** Element whose subtree changes when more results load. */
  resultsRoot(): Element | null
  results(): OrganicResult[]
}

const param = (name: string) => new URLSearchParams(location.search).get(name)?.trim() || null
const first = (...sels: string[]) => {
  for (const s of sels) {
    const el = document.querySelector(s)
    if (el) return el
  }
  return null
}
const toUrl = (href: string | null | undefined): URL | null => {
  if (!href) return null
  try {
    return new URL(href, location.href)
  } catch {
    return null
  }
}

const google: Engine = {
  id: "google",
  query: () => param("q"),
  anchor: () => first("#rso", "#search", "#center_col"),
  resultsRoot: () => first("#search", "#center_col"),
  results() {
    const root = this.resultsRoot()
    if (!root) return []
    const seen = new Set<HTMLElement>()
    const out: OrganicResult[] = []
    for (const h3 of root.querySelectorAll("a h3")) {
      const a = h3.closest("a")
      let url = toUrl(a?.getAttribute("href"))
      if (!a || !url) continue
      if (url.hostname.endsWith("google.com") && url.pathname === "/url") url = toUrl(url.searchParams.get("q") ?? url.searchParams.get("url"))
      const container = (a.closest(".MjjYud") ?? a.closest(".g") ?? a.closest("[data-hveid]") ?? a.parentElement) as HTMLElement | null
      if (!container || seen.has(container)) continue
      // Late-2026 markup links through opaque /goto?url=… redirects: read the displayed address
      // ("https://doc.rust-lang.org › book › …") instead. Results without one stay unmarked.
      if (!url || url.hostname.endsWith("google.com")) {
        const cite = container.querySelector("cite")?.textContent?.trim().split(/\s|›/)[0]
        url = cite && /^https?:\/\//i.test(cite) ? toUrl(cite) : null
      }
      if (!url || url.hostname.endsWith("google.com")) continue
      seen.add(container)
      out.push({ container, url })
    }
    return out
  },
}

/** Bing wraps result links as /ck/a?...&u=a1<base64url(target)>. */
function decodeBing(href: URL): URL | null {
  if (!href.hostname.endsWith("bing.com")) return href
  const enc = href.searchParams.get("u")
  if (!enc?.startsWith("a1")) return null
  try {
    let b64 = enc.slice(2).replace(/-/g, "+").replace(/_/g, "/")
    b64 += "=".repeat((4 - (b64.length % 4)) % 4)
    return toUrl(atob(b64))
  } catch {
    return null
  }
}

const bing: Engine = {
  id: "bing",
  query: () => param("q"),
  anchor: () => first("#b_results"),
  resultsRoot: () => first("#b_results"),
  results() {
    const out: OrganicResult[] = []
    for (const li of document.querySelectorAll<HTMLElement>("#b_results > li.b_algo")) {
      const href = toUrl(li.querySelector("h2 a")?.getAttribute("href"))
      let url = href ? decodeBing(href) : null
      if (!url) {
        const cite = li.querySelector("cite")?.textContent?.trim().split(/\s|›/)[0]
        url = cite ? toUrl(cite.startsWith("http") ? cite : `https://${cite}`) : null
      }
      if (url) out.push({ container: li, url })
    }
    return out
  },
}

export function detectEngine(): Engine | null {
  const h = location.hostname
  if (h === "www.google.com" && location.pathname === "/search") return google
  if (h === "www.bing.com" && location.pathname === "/search") return bing
  return null
}
