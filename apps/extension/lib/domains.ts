/** Same rule as normalize_domain + host_suffixes in truth_lens.rs. */
export function normalizeHost(host: string): string {
  const h = host.toLowerCase().replace(/\.$/, "")
  return h.startsWith("www.") ? h.slice(4) : h
}

export function isTrusted(host: string, trusted: ReadonlySet<string>): boolean {
  let h = normalizeHost(host)
  for (;;) {
    if (trusted.has(h)) return true
    const dot = h.indexOf(".")
    if (dot < 0) return false
    h = h.slice(dot + 1)
    if (!h.includes(".")) return false // never match a bare TLD
  }
}

/** Only http(s) links are ever rendered; indexed text is untrusted. */
export function safeHref(raw: string): string | undefined {
  try {
    const u = new URL(raw)
    return u.protocol === "https:" || u.protocol === "http:" ? u.href : undefined
  } catch {
    return undefined
  }
}

/** Splits a snippet with U+0002/U+0003 markers into [text, isMatch] parts. */
export function snippetParts(snippet: string): Array<[string, boolean]> {
  const out: Array<[string, boolean]> = []
  for (const chunk of snippet.split("\u0002")) {
    const end = chunk.indexOf("\u0003")
    if (end < 0) {
      if (chunk) out.push([chunk, false])
    } else {
      out.push([chunk.slice(0, end), true])
      if (end + 1 < chunk.length) out.push([chunk.slice(end + 1), false])
    }
  }
  return out
}
