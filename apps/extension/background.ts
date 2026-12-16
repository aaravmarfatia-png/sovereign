// MV3 service worker. Owns the single persistent native-messaging port
// (spawning the host per query costs ~100-200ms; a warm port answers in <1ms).
// An open native port also keeps the worker alive while in use.

import {
  CONTENT_SCRIPT_METHODS,
  NATIVE_HOST,
  type Method,
  type RpcRequestMessage,
  type RpcResponse,
} from "~lib/protocol"
import { installAutoIndex } from "~lib/autoindex"
import { installFocusShield } from "~lib/focusShield"

const TIMEOUT_MS = 4000
const DOMAINS_TTL_MS = 60_000
const METHODS: ReadonlySet<Method> = new Set(["ping", "search", "domains", "index"])

type Pending = { resolve: (r: RpcResponse) => void; timer: ReturnType<typeof setTimeout> }

let port: chrome.runtime.Port | null = null
let nextId = 1
const pending = new Map<number, Pending>()
let domainsCache: { at: number; res: RpcResponse } | null = null

function failAll(message: string) {
  for (const [id, p] of pending) {
    clearTimeout(p.timer)
    p.resolve({ id, ok: false, error: { kind: "bridge", message } })
  }
  pending.clear()
}

function connect(): chrome.runtime.Port {
  if (port) return port
  const p = chrome.runtime.connectNative(NATIVE_HOST)
  p.onMessage.addListener((msg: RpcResponse) => {
    const entry = pending.get(msg.id)
    if (!entry) return
    clearTimeout(entry.timer)
    pending.delete(msg.id)
    entry.resolve(msg)
  })
  p.onDisconnect.addListener(() => {
    // "Specified native messaging host not found." => app never ran / not installed.
    const reason = chrome.runtime.lastError?.message ?? "Sovereign host disconnected"
    port = null
    domainsCache = null
    failAll(reason)
  })
  port = p
  return p
}

function call(method: Method, params: unknown): Promise<RpcResponse> {
  const id = nextId++
  return new Promise((resolve) => {
    const timer = setTimeout(() => {
      pending.delete(id)
      resolve({ id, ok: false, error: { kind: "timeout", message: `${method} timed out` } })
    }, TIMEOUT_MS)
    pending.set(id, { resolve, timer })
    try {
      connect().postMessage({ id, method, params })
    } catch (e) {
      clearTimeout(timer)
      pending.delete(id)
      port = null
      resolve({ id, ok: false, error: { kind: "bridge", message: String(e) } })
    }
  })
}

async function handle(msg: RpcRequestMessage): Promise<RpcResponse> {
  if (msg.method === "domains") {
    if (domainsCache && Date.now() - domainsCache.at < DOMAINS_TTL_MS) return domainsCache.res
    const res = await call("domains", undefined)
    if (res.ok) domainsCache = { at: Date.now(), res }
    return res
  }
  if (msg.method === "index") domainsCache = null // may have added a domain
  return call(msg.method, msg.params)
}

chrome.runtime.onMessage.addListener((raw: unknown, sender, sendResponse) => {
  const msg = raw as Partial<RpcRequestMessage> | null
  if (sender.id !== chrome.runtime.id || msg?.kind !== "sov-rpc" || !msg.method || !METHODS.has(msg.method)) return
  // Content scripts (sender.tab set) get read-only methods; writes come from the popup.
  if (sender.tab && !CONTENT_SCRIPT_METHODS.has(msg.method)) {
    sendResponse({ id: 0, ok: false, error: { kind: "forbidden", message: `${msg.method} not allowed here` } })
    return
  }
  handle(msg as RpcRequestMessage).then(sendResponse)
  return true // async response
})

// Warm the host so the first search on a results page doesn't pay the spawn cost.
chrome.runtime.onStartup.addListener(() => void call("ping", undefined))
chrome.runtime.onInstalled.addListener(() => void call("ping", undefined))

async function trustedDomains(): Promise<ReadonlySet<string>> {
  const res = await handle({ kind: "sov-rpc", method: "domains" })
  return new Set(res.ok ? (res.result as string[]) : [])
}

// Index calls made here bypass the message channel: the URL comes from Chrome's
// tab record, not from page content, and trust_domain is always false.
installAutoIndex({
  trustedDomains,
  index: async (page) => {
    const res = await call("index", { ...page, trust_domain: false })
    return res.ok ? (res.result as string) : null
  },
})

// The permission prompt can close the popup before its promise resolves, so the
// popup's own "save autoIndex" may never run. Treat any newly granted https
// origin as consent to auto-index.
chrome.permissions.onAdded.addListener((p) => {
  if (p.origins?.some((o) => o.startsWith("https://"))) void chrome.storage.sync.set({ autoIndex: true })
})

installFocusShield()
