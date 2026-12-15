// Truth Lens: injects "Verified Human Results" from the local index above the
// engine's results, and marks/dims organic results by trusted-domain status.
// Rendered in a shadow root, so the page's CSS can't restyle it and ours can't leak.

import type { PlasmoCSConfig, PlasmoGetInlineAnchor, PlasmoGetShadowHostId, PlasmoGetStyle } from "plasmo"
import { useCallback, useEffect, useRef, useState, type KeyboardEvent } from "react"

import { isTrusted, safeHref, snippetParts } from "~lib/domains"
import { detectEngine, type Engine } from "~lib/engines"
import { DEFAULT_SETTINGS, type SearchHit, type Settings } from "~lib/protocol"
import { describeError, rpc } from "~lib/rpc"

export const config: PlasmoCSConfig = {
  matches: ["https://www.google.com/search*", "https://www.bing.com/search*"],
  run_at: "document_idle",
}

// Plasmo treats a null anchor as "not yet" and keeps observing the DOM
// (templates/static/common/csui.ts); its type just doesn't allow null.
export const getInlineAnchor = (() => {
  const element = detectEngine()?.anchor()
  return element ? { element, insertPosition: "beforebegin" as const } : null
}) as unknown as PlasmoGetInlineAnchor

export const getShadowHostId: PlasmoGetShadowHostId = () => "sovereign-truth-lens"

export const getStyle: PlasmoGetStyle = () => {
  const style = document.createElement("style")
  style.textContent = PANEL_CSS
  return style
}

const MAX_HITS = 6
const PAGE_STYLE_ID = "sovereign-page-style"

// ---------------------------------------------------------------------------
// Organic-result annotation (outside our shadow root, so attribute + one stylesheet)
// ---------------------------------------------------------------------------

function ensurePageStyle() {
  if (document.getElementById(PAGE_STYLE_ID)) return
  const s = document.createElement("style")
  s.id = PAGE_STYLE_ID
  s.textContent = `
    [data-sov="trusted"] { box-shadow: inset 3px 0 0 #16a34a; padding-left: 6px; }
    html[data-sov-dim] [data-sov="untrusted"] { opacity: .4; }
    html[data-sov-dim] [data-sov="untrusted"]:hover,
    html[data-sov-dim] [data-sov="untrusted"]:focus-within { opacity: 1; }`
  document.head.append(s)
}

/** Returns [trusted, total] for the results currently on the page. */
function annotate(engine: Engine, trusted: ReadonlySet<string>): [number, number] {
  let t = 0
  const results = engine.results()
  for (const { container, url } of results) {
    const ok = isTrusted(url.hostname, trusted)
    if (ok) t++
    const v = ok ? "trusted" : "untrusted"
    if (container.dataset.sov !== v) container.dataset.sov = v
  }
  return [t, results.length]
}

// ---------------------------------------------------------------------------
// Panel
// ---------------------------------------------------------------------------

type State =
  | { status: "loading" }
  | { status: "ready"; hits: SearchHit[] }
  | { status: "offline"; message: string }

function Snippet({ text }: { text: string }) {
  return (
    <span className="snippet">
      {snippetParts(text).map(([t, hit], i) => (hit ? <mark key={i}>{t}</mark> : <span key={i}>{t}</span>))}
    </span>
  )
}

export default function TruthLens() {
  const engine = useRef(detectEngine()).current
  const query = engine?.query() ?? null
  const [state, setState] = useState<State>({ status: "loading" })
  const [onPage, setOnPage] = useState<[number, number]>([0, 0])
  const [collapsed, setCollapsed] = useState(false)
  const listRef = useRef<HTMLOListElement>(null)

  // Local index search.
  useEffect(() => {
    if (!query) return
    let live = true
    rpc("search", { q: query, limit: MAX_HITS })
      .then((hits) => live && setState({ status: "ready", hits }))
      .catch((e) => live && setState({ status: "offline", message: describeError(e).message }))
    return () => {
      live = false
    }
  }, [query])

  // Trusted-domain marking; re-run when the engine appends results.
  useEffect(() => {
    if (!engine) return
    let observer: MutationObserver | undefined
    let frame = 0
    let cancelled = false
    ;(async () => {
      const [domains, stored] = await Promise.all([
        rpc("domains").catch(() => null),
        chrome.storage.sync.get(DEFAULT_SETTINGS) as Promise<Settings>,
      ])
      if (cancelled || !domains) return
      const trusted = new Set(domains)
      ensurePageStyle()
      document.documentElement.toggleAttribute("data-sov-dim", stored.dimUntrusted)
      setOnPage(annotate(engine, trusted))
      const root = engine.resultsRoot()
      if (!root) return
      observer = new MutationObserver(() => {
        cancelAnimationFrame(frame)
        frame = requestAnimationFrame(() => setOnPage(annotate(engine, trusted)))
      })
      observer.observe(root, { childList: true, subtree: true })
    })()
    const onSettings = (changes: Record<string, chrome.storage.StorageChange>, area: string) => {
      if (area === "sync" && "dimUntrusted" in changes)
        document.documentElement.toggleAttribute("data-sov-dim", Boolean(changes.dimUntrusted?.newValue))
    }
    chrome.storage.onChanged.addListener(onSettings)
    return () => {
      cancelled = true
      observer?.disconnect()
      cancelAnimationFrame(frame)
      chrome.storage.onChanged.removeListener(onSettings)
    }
  }, [engine])

  // Alt+J jumps into the panel from anywhere on the page.
  useEffect(() => {
    const onKey = (e: globalThis.KeyboardEvent) => {
      if (e.altKey && !e.ctrlKey && !e.metaKey && e.code === "KeyJ") {
        const firstLink = listRef.current?.querySelector("a")
        if (firstLink) {
          e.preventDefault()
          setCollapsed(false)
          firstLink.focus()
        }
      }
    }
    window.addEventListener("keydown", onKey, true)
    return () => window.removeEventListener("keydown", onKey, true)
  }, [])

  const onListKey = useCallback((e: KeyboardEvent<HTMLOListElement>) => {
    const links = Array.from(listRef.current?.querySelectorAll("a") ?? [])
    const i = links.indexOf(e.target as HTMLAnchorElement)
    if (i < 0) return
    const go = (j: number) => {
      e.preventDefault()
      links[(j + links.length) % links.length]?.focus()
    }
    if (e.key === "ArrowDown" || e.key === "j") go(i + 1)
    else if (e.key === "ArrowUp" || e.key === "k") go(i - 1)
    else if (e.key === "Escape") (e.target as HTMLElement).blur()
  }, [])

  if (!engine || !query) return null

  const [trustedCount, total] = onPage
  const hits = state.status === "ready" ? state.hits : []

  return (
    <section className="panel" aria-label="Verified Human Results">
      <header>
        <button className="toggle" onClick={() => setCollapsed((c) => !c)} aria-expanded={!collapsed}>
          {collapsed ? "▸" : "▾"} Verified Human Results
        </button>
        <span className="meta">
          {state.status === "loading" && "searching…"}
          {state.status === "ready" && `${hits.length} local`}
          {state.status === "offline" && "app not connected"}
          {total > 0 && ` · ${trustedCount}/${total} trusted on page`}
          <span className="hint"> · Alt+J</span>
        </span>
      </header>
      {!collapsed && state.status === "offline" && <p className="note" title={state.message}>{state.message}</p>}
      {!collapsed && state.status === "ready" && hits.length === 0 && (
        <p className="note">No matches in your trusted index.</p>
      )}
      {!collapsed && hits.length > 0 && (
        <ol ref={listRef} onKeyDown={onListKey}>
          {hits.map((h) => {
            const href = safeHref(h.url)
            if (!href) return null
            return (
              <li key={h.id}>
                <a href={href} rel="noopener noreferrer">
                  <span className="title">{h.title || h.url}</span>
                  <span className="domain">{h.domain}</span>
                </a>
                <Snippet text={h.snippet} />
              </li>
            )
          })}
        </ol>
      )}
    </section>
  )
}

const PANEL_CSS = `
:host { all: initial; display: block; margin: 0 0 16px; max-width: 652px; }
.panel { font: 13px/1.4 ui-sans-serif, system-ui, -apple-system, sans-serif; color: #1f2937;
  border: 1px solid #d1d5db; border-left: 3px solid #16a34a; border-radius: 4px; padding: 8px 10px; background: #fff; }
header { display: flex; gap: 8px; align-items: baseline; flex-wrap: wrap; }
.toggle { all: unset; cursor: pointer; font-weight: 600; }
.toggle:focus-visible, a:focus-visible { outline: 2px solid #16a34a; outline-offset: 1px; }
.meta { color: #6b7280; font-size: 12px; }
.hint { opacity: .7; }
.note { margin: 6px 0 0; color: #6b7280; font-size: 12px; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
ol { list-style: none; margin: 6px 0 0; padding: 0; display: grid; gap: 6px; }
a { color: #1a0dab; text-decoration: none; display: flex; gap: 8px; align-items: baseline; }
a:hover .title, a:focus .title { text-decoration: underline; }
.title { font-size: 14px; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
.domain { color: #15803d; font-size: 12px; flex: none; }
.snippet { display: block; color: #4b5563; font-size: 12px; overflow: hidden; display: -webkit-box;
  -webkit-line-clamp: 2; -webkit-box-orient: vertical; }
mark { background: #dcfce7; color: inherit; }
@media (prefers-color-scheme: dark) {
  .panel { background: #1f1f1f; color: #e5e7eb; border-color: #3f3f46; }
  a { color: #8ab4f8; } .domain { color: #4ade80; } .snippet, .meta, .note { color: #9ca3af; }
  mark { background: #14532d; }
}`
