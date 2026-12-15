// Shapes shared by the background worker, content scripts and popup.
// Must match src-tauri/src/native_host.rs and models.rs.

export const NATIVE_HOST = "app.sovereign.host"

export type HostError = { kind: string; message: string }
export type RpcResponse<T = unknown> =
  | { id: number; ok: true; result: T }
  | { id: number; ok: false; error: HostError }

export type SearchHit = {
  id: number
  url: string
  title: string
  domain: string
  /** Matched terms wrapped in U+0002 … U+0003. */
  snippet: string
  score: number
}

export type IndexOutcome = "inserted" | "updated" | "unchanged"

export type Methods = {
  ping: { params: undefined; result: { version: string } }
  search: { params: { q: string; limit?: number }; result: SearchHit[] }
  domains: { params: undefined; result: string[] }
  index: { params: { url: string; title: string; text: string; trust_domain?: boolean }; result: IndexOutcome }
}
export type Method = keyof Methods

/** Message from a content script / popup to the background worker. */
export type RpcRequestMessage = { kind: "sov-rpc"; method: Method; params?: unknown }

/** Methods content scripts on search pages may call. Indexing is popup-only. */
export const CONTENT_SCRIPT_METHODS: ReadonlySet<Method> = new Set(["search", "domains"])

export type Settings = { dimUntrusted: boolean; autoIndex: boolean }
export const DEFAULT_SETTINGS: Settings = { dimUntrusted: true, autoIndex: false }

/** Match pattern granting access to a trusted domain and its subdomains. */
export const originFor = (domain: string) => `https://*.${domain}/*`
