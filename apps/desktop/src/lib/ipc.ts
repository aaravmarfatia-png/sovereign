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

// ---------------------------------------------------------------------------
// SubKill (mirrors models.rs / commands.rs)
// ---------------------------------------------------------------------------

export type BillingCycle = "weekly" | "monthly" | "quarterly" | "yearly" | "unknown"
export type SubscriptionStatus = "active" | "cancel_pending" | "cancelled" | "error"
export type JobStatus = "queued" | "running" | "needs_user" | "succeeded" | "failed"
export type CancellationJob = {
  id: number
  subscription_id: string
  status: JobStatus
  attempt: number
  current_step: string | null
  last_error: string | null
  evidence_path: string | null
  queued_at: string
  started_at: string | null
  finished_at: string | null
  dry_run: boolean
  headed: boolean
  detail: string | null
}
export type Subscription = {
  id: string
  service_name: string
  login_url: string
  billing_url: string | null
  username_hint: string | null
  amount_minor: number | null
  currency: string
  billing_cycle: BillingCycle
  next_renewal: string | null
  script_id: string
  status: SubscriptionStatus
  created_at: string
  updated_at: string
}
export type SubscriptionView = Subscription & { last_job: CancellationJob | null }
export type NewSubscription = {
  service_name: string
  login_url: string
  billing_url: string | null
  username: string
  password: string
  amount_minor: number | null
  currency: string | null
  billing_cycle: BillingCycle | null
  next_renewal: string | null
  script_id: string | null
}
export type LedgerEntry = {
  id: number
  subscription_id: string | null
  job_id: number | null
  service_name: string
  amount_minor: number
  currency: string
  cycles_per_year: number
  saved_minor: number
  created_at: string
}
export type Savings = { totals: { currency: string; saved_minor: number; cancellations: number }[]; entries: LedgerEntry[] }

export const SUBKILL_EVENT = "subkill-job"

export const subkillApi = {
  list: () => invoke<SubscriptionView[]>("subkill_list"),
  add: (sub: NewSubscription) => invoke<Subscription>("subkill_add", { sub }),
  remove: (id: string) => invoke<void>("subkill_delete", { id }),
  cancel: (id: string, dryRun: boolean, headed: boolean) =>
    invoke<CancellationJob>("subkill_cancel", { id, dryRun, headed }),
  resolve: (jobId: number, cancelledByHand: boolean) =>
    invoke<CancellationJob>("subkill_resolve", { jobId, cancelledByHand }),
  jobs: (id: string) => invoke<CancellationJob[]>("subkill_jobs", { id }),
  savings: () => invoke<Savings>("subkill_savings"),
  scripts: () => invoke<Array<[string, string]>>("subkill_scripts"),
  setCredentials: (id: string, username: string, password: string) =>
    invoke<Subscription>("subkill_set_credentials", { id, username, password }),
  hasCredentials: (id: string) => invoke<boolean>("subkill_has_credentials", { id }),
}

/** Minor units -> "USD 12.99". Amounts are never converted between currencies. */
export const money = (minor: number | null, currency: string) =>
  minor === null ? "" : `${currency} ${(minor / 100).toFixed(2)}`

/** "12.99" -> 1299; empty -> null; garbage -> undefined. */
export function parseMoney(s: string): number | null | undefined {
  const t = s.trim()
  if (!t) return null
  if (!/^\d{1,7}(\.\d{1,2})?$/.test(t)) return undefined
  const [w, f = ""] = t.split(".")
  return Number(w) * 100 + Number(f.padEnd(2, "0"))
}

// ---------------------------------------------------------------------------
// Library (F-03) and notes
// ---------------------------------------------------------------------------

export const LIBRARY_EVENT = "library-changed"
export type LibraryChange = { files: string[]; notes: boolean }
export type LibraryInfo = { dir: string; watching: boolean; synced_by: string | null }
export type NoteMeta = { name: string; modified: string | null; bytes: number }

export const libraryApi = {
  info: () => invoke<LibraryInfo>("library_info"),
  move: (dir: string) => invoke<LibraryInfo>("library_move", { dir }),
  exportNow: () => invoke<void>("library_export"),
  notes: () => invoke<NoteMeta[]>("notes_list"),
  read: (name: string) => invoke<string>("notes_read", { name }),
  write: (name: string, body: string) => invoke<NoteMeta>("notes_write", { name, body }),
  remove: (name: string) => invoke<void>("notes_delete", { name }),
}

// ---------------------------------------------------------------------------
// Life Vault (F-05)
// ---------------------------------------------------------------------------

export const VAULT_EVENT = "vault-doc"
export const DOC_TYPES = [
  "medical_bill", "utility_bill", "invoice", "receipt", "bank_statement", "tax_form",
  "insurance", "id_document", "contract", "letter", "unknown",
] as const
export type DocType = (typeof DOC_TYPES)[number]
export type DocStatus = "pending" | "processing" | "filed" | "needs_review" | "failed"
export type VaultDocument = {
  id: number
  sha256: string
  original_name: string
  stored_path: string
  mime: string
  doc_type: DocType
  doc_date: string | null
  amount_minor: number | null
  currency: string | null
  ocr_confidence: number | null
  status: DocStatus
  error: string | null
  created_at: string
  processed_at: string | null
}
export type VaultStatus = { dir: string; tesseract: string | null; counts: Array<[DocStatus, number]> }
export type DocEdit = { doc_type: DocType; doc_date: string | null; amount_minor: number | null; currency: string | null }

export const vaultApi = {
  status: () => invoke<VaultStatus>("vault_status"),
  list: (q?: string) => invoke<VaultDocument[]>("vault_list", { q: q || null }),
  text: (id: number) => invoke<string>("vault_text", { id }),
  ingest: (paths: string[]) => invoke<number>("vault_ingest", { paths }),
  update: (id: number, edit: DocEdit) => invoke<VaultDocument>("vault_update", { id, edit }),
  forget: (id: number) => invoke<void>("vault_forget", { id }),
  reveal: (id: number) => invoke<void>("vault_reveal", { id }),
  rescan: () => invoke<number>("vault_rescan"),
}

export const fileName = (p: string) => p.split(/[\\/]/).pop() ?? p

// ---------------------------------------------------------------------------
// License
// ---------------------------------------------------------------------------

export type Tier = "starter" | "plus" | "pro"
export const TIERS: Array<{ id: Tier; name: string; price: string; adds: string }> = [
  { id: "starter", name: "Starter", price: "$20", adds: "sync your library through iCloud/Dropbox, Truth Lens bulk imports" },
  { id: "plus", name: "Plus", price: "$40", adds: "everything in Starter + Life Vault auto-filing" },
  { id: "pro", name: "Pro", price: "$50", adds: "everything + live SubKill cancellations" },
]
export type License = { tier: Tier; v: number; product: string; id: string; name: string; order: string | null; issued: string }
export type LicenseStatus =
  | { state: "licensed"; license: License }
  | { state: "evaluation"; days_left: number }
  | { state: "expired" }

export const licenseApi = {
  status: () => invoke<LicenseStatus>("license_status"),
  activate: (key: string) => invoke<License>("license_activate", { key }),
  remove: () => invoke<void>("license_remove"),
}
