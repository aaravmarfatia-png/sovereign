// Truth Lens on Google/Bing, injected by the browser into an isolated world
// (page scripts can't see or call it). Shows "Verified Human Results" from the
// local index above the engine's results and marks/dims organic results by
// trusted-domain status. All data arrives from the main process; this script
// never talks to the core itself. Port of apps/extension/contents/truth-lens.tsx.

import { isTrusted, safeHref, snippetParts } from "../../../extension/lib/domains"
import { detectEngine, type Engine } from "../../../extension/lib/engines"

type Hit = { id: number; url: string; title: string; domain: string; snippet: string }
type Data = { query: string; hits: Hit[] | null; error: string | null; trusted: string[]; dim: boolean }

const HOST_ID = "sovereign-truth-lens"
const PAGE_STYLE_ID = "sovereign-page-style"

const PANEL_CSS = `
:host { all: initial; display: block; margin: 0 0 16px; max-width: 652px; }
.panel { font: 13px/1.4 ui-sans-serif, system-ui, -apple-system, sans-serif; color: #1f2937;
  border: 1px solid #d1d5db; border-left: 3px solid #16a34a; border-radius: 4px; padding: 8px 10px; background: #fff; }
header { display: flex; gap: 8px; align-items: baseline; flex-wrap: wrap; }
.toggle { all: unset; cursor: pointer; font-weight: 600; }
.toggle:focus-visible, a:focus-visible { outline: 2px solid #16a34a; outline-offset: 1px; }
.meta { color: #6b7280; font-size: 12px; }
.note { margin: 6px 0 0; color: #6b7280; font-size: 12px; }
ol { list-style: none; margin: 6px 0 0; padding: 0; display: grid; gap: 6px; }
ol[hidden], .note[hidden] { display: none; }
a { color: #1a0dab; text-decoration: none; display: flex; gap: 8px; align-items: baseline; }
a:hover .title, a:focus .title { text-decoration: underline; }
.title { font-size: 14px; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
.domain { color: #15803d; font-size: 12px; flex: none; }
.snippet { color: #4b5563; font-size: 12px; overflow: hidden; display: -webkit-box; -webkit-line-clamp: 2; -webkit-box-orient: vertical; }
mark { background: #dcfce7; color: inherit; }
@media (prefers-color-scheme: dark) {
  .panel { background: #1f1f1f; color: #e5e7eb; border-color: #3f3f46; }
  a { color: #8ab4f8; } .domain { color: #4ade80; } .snippet, .meta, .note { color: #9ca3af; }
  mark { background: #14532d; }
}`

function el<K extends keyof HTMLElementTagNameMap>(tag: K, cls?: string, text?: string): HTMLElementTagNameMap[K] {
  const e = document.createElement(tag)
  if (cls) e.className = cls
  if (text !== undefined) e.textContent = text // textContent only: indexed text is untrusted
  return e
}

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

function render(engine: Engine, data: Data) {
  document.getElementById(HOST_ID)?.remove()
  const anchor = engine.anchor()
  if (!anchor?.parentElement) return false
  const host = el("div")
  host.id = HOST_ID
  const root = host.attachShadow({ mode: "closed" })
  const style = el("style")
  style.textContent = PANEL_CSS
  const panel = el("section", "panel")
  panel.setAttribute("aria-label", "Verified Human Results")
  const header = el("header")
  const toggle = el("button", "toggle", "▾ Verified Human Results")
  toggle.setAttribute("aria-expanded", "true")
  const meta = el("span", "meta")
  header.append(toggle, meta)
  panel.append(header)

  const hits = data.hits ?? []
  const note = el("p", "note")
  const list = el("ol")
  if (data.error) note.textContent = data.error
  else if (hits.length === 0) note.textContent = "No matches in your trusted index."
  else note.hidden = true
  for (const h of hits) {
    const href = safeHref(h.url)
    if (!href) continue
    const li = el("li")
    const a = el("a")
    a.href = href
    a.rel = "noopener noreferrer"
    a.append(el("span", "title", h.title || h.url), el("span", "domain", h.domain))
    const snip = el("span", "snippet")
    for (const [t, isHit] of snippetParts(h.snippet)) snip.append(isHit ? el("mark", undefined, t) : document.createTextNode(t))
    li.append(a, snip)
    list.append(li)
  }
  list.hidden = hits.length === 0
  panel.append(note, list)
  root.append(style, panel)

  let collapsed = false
  toggle.addEventListener("click", () => {
    collapsed = !collapsed
    toggle.textContent = `${collapsed ? "▸" : "▾"} Verified Human Results`
    toggle.setAttribute("aria-expanded", String(!collapsed))
    list.hidden = collapsed || hits.length === 0
    note.hidden = collapsed || (!data.error && hits.length > 0)
  })
  // j/k or arrows move between results; Alt+J jumps in from anywhere.
  list.addEventListener("keydown", (e) => {
    const links = Array.from(list.querySelectorAll("a"))
    const i = links.indexOf(e.target as HTMLAnchorElement)
    if (i < 0) return
    const go = (j: number) => {
      e.preventDefault()
      links[(j + links.length) % links.length]?.focus()
    }
    if (e.key === "ArrowDown" || e.key === "j") go(i + 1)
    else if (e.key === "ArrowUp" || e.key === "k") go(i - 1)
    else if (e.key === "Escape") (e.target as HTMLElement).blur()
  })
  window.addEventListener(
    "keydown",
    (e) => {
      if (e.altKey && !e.ctrlKey && !e.metaKey && e.code === "KeyJ") {
        const first = list.querySelector("a")
        if (first) {
          e.preventDefault()
          first.focus()
        }
      }
    },
    true,
  )

  anchor.parentElement.insertBefore(host, anchor)

  const trusted = new Set(data.trusted)
  ensurePageStyle()
  document.documentElement.toggleAttribute("data-sov-dim", data.dim)
  const updateMeta = () => {
    const [t, total] = annotate(engine, trusted)
    meta.textContent = `${data.error ? "core offline" : `${hits.length} local`}${total > 0 ? ` · ${t}/${total} trusted on page` : ""} · Alt+J`
  }
  updateMeta()
  const resultsRoot = engine.resultsRoot()
  if (resultsRoot) {
    let frame = 0
    new MutationObserver(() => {
      cancelAnimationFrame(frame)
      frame = requestAnimationFrame(updateMeta)
    }).observe(resultsRoot, { childList: true, subtree: true })
  }
  return true
}

function run(data: Data) {
  const engine = detectEngine()
  if (!engine || engine.query() !== data.query) return "skip"
  if (render(engine, data)) return "rendered"
  // Results not in the DOM yet: wait for them (up to 8 s).
  const obs = new MutationObserver(() => {
    if (render(engine, data)) obs.disconnect()
  })
  obs.observe(document.documentElement, { childList: true, subtree: true })
  setTimeout(() => obs.disconnect(), 8000)
  return "waiting"
}

;(globalThis as unknown as { __sovTruthLens: typeof run }).__sovTruthLens = run
