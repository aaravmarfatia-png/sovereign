import { invoke } from "@tauri-apps/api/core"

/** Mirrors AppError's serialized form in src-tauri/src/error.rs. */
export type AppError = { kind: string; message: string }

export function errorMessage(e: unknown): string {
  if (e && typeof e === "object" && "message" in e) return String((e as AppError).message)
  return String(e)
}

export type SearchHit = { id: number; url: string; title: string; domain: string; snippet: string; score: number }
export type DomainSource = "seed_pre2023" | "forum" | "user"
export type TrustedDomain = {
  id: number
  domain: string
  source: DomainSource
  trust_weight: number
  first_seen_year: number | null
  blocked: boolean
  note: string | null
  added_at: string
  page_count: number
}
export type BridgeStatus = { host_path: string | null; manifests: string[] }

export const api = {
  search: (q: string, limit = 25) => invoke<SearchHit[]>("truth_search", { q, limit }),
  domains: () => invoke<TrustedDomain[]>("truth_domains"),
  addDomain: (domain: string, weight?: number) => invoke<TrustedDomain>("truth_add_domain", { domain, weight }),
  setBlocked: (id: number, blocked: boolean) => invoke<TrustedDomain>("truth_set_blocked", { id, blocked }),
  setWeight: (id: number, weight: number) => invoke<TrustedDomain>("truth_set_weight", { id, weight }),
  removeDomain: (id: number) => invoke<void>("truth_remove_domain", { id }),
  bridgeStatus: () => invoke<BridgeStatus>("truth_bridge_status"),
  importStart: (spec: ImportSpec) => invoke<void>("truth_import_start", { spec }),
  importCancel: () => invoke<void>("truth_import_cancel"),
}

export const IMPORT_EVENT = "truth-import"
export type ImportSpec =
  | { source: "hacker_news"; min_points: number; since: number | null; max_items: number; with_comments: boolean }
  | { source: "stack_exchange"; site: string; tagged: string | null; min_score: number; max_items: number; api_key: string | null }
export type ImportProgress = {
  source: string
  fetched: number
  inserted: number
  updated: number
  unchanged: number
  skipped: number
  done: boolean
  cancelled: boolean
  error: string | null
  note: string | null
}

/** Splits a snippet with U+0002/U+0003 match markers into [text, isMatch] parts. */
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

export const isTypingTarget = (t: EventTarget | null) =>
  t instanceof HTMLInputElement || t instanceof HTMLTextAreaElement || (t instanceof HTMLElement && t.isContentEditable)
