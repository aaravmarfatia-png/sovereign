import { listen } from "@tauri-apps/api/event"
import { openUrl } from "@tauri-apps/plugin-opener"
import { useEffect, useRef, useState } from "react"

import { ImportTab } from "@/views/ImportTab"
import { api, isTypingTarget, LIBRARY_EVENT, snippetParts, type BridgeStatus } from "@/lib/ipc"
import { useTruth } from "@/lib/truthStore"
import { Hints, Key } from "@/lib/Keys"

type Tab = "search" | "domains" | "import"

const clampIndex = (i: number, n: number) => (n === 0 ? 0 : Math.max(0, Math.min(n - 1, i)))
const openSafe = (url: string) => {
  if (/^https?:\/\//i.test(url)) void openUrl(url)
}

export function TruthLens() {
  const [tab, setTab] = useState<Tab>("search")
  const error = useTruth((s) => s.error)

  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (isTypingTarget(e.target) || e.metaKey || e.ctrlKey || e.altKey) return
      if (e.key === "1") setTab("search")
      if (e.key === "2") setTab("domains")
      if (e.key === "3") setTab("import")
    }
    window.addEventListener("keydown", onKey)
    return () => window.removeEventListener("keydown", onKey)
  }, [])

  return (
    <div className="flex h-full flex-col">
      <nav className="flex min-h-10 flex-wrap items-center gap-x-4 gap-y-1 border-b border-neutral-800 px-3 py-2 text-neutral-500">
        <span className="text-neutral-300">Truth Lens</span>
        {(["search", "domains", "import"] as const).map((t, i) => (
          <button key={t} onClick={() => setTab(t)} className={`flex h-6 items-center gap-1.5 px-1.5 ${tab === t ? "bg-neutral-900 text-neutral-100" : "hover:text-neutral-300"}`}>
            <Key k={String(i + 1)} /> {t}
          </button>
        ))}
        {error && <span className="ml-auto truncate text-bad">{error}</span>}
      </nav>
      <div className="min-h-0 flex-1 overflow-auto">{tab === "search" ? <SearchTab /> : tab === "domains" ? <DomainsTab /> : <ImportTab />}</div>
      <BridgeFooter />
    </div>
  )
}

function SearchTab() {
  const { query, hits, searchMs, setQuery, runSearch } = useTruth()
  const [sel, setSel] = useState(0)
  const input = useRef<HTMLInputElement>(null)
  const list = useRef<HTMLOListElement>(null)

  useEffect(() => {
    const t = setTimeout(() => void runSearch().then(() => setSel(0)), 60)
    return () => clearTimeout(t)
  }, [query, runSearch])

  useEffect(() => {
    input.current?.focus()
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "/" && !isTypingTarget(e.target)) {
        e.preventDefault()
        input.current?.select()
      }
    }
    window.addEventListener("keydown", onKey)
    return () => window.removeEventListener("keydown", onKey)
  }, [])

  useEffect(() => {
    list.current?.children[sel]?.scrollIntoView({ block: "nearest" })
  }, [sel])

  const onKeyDown = (e: React.KeyboardEvent) => {
    const fromInput = e.target === input.current
    if (e.key === "ArrowDown" || (!fromInput && e.key === "j")) setSel((i) => clampIndex(i + 1, hits.length))
    else if (e.key === "ArrowUp" || (!fromInput && e.key === "k")) setSel((i) => clampIndex(i - 1, hits.length))
    else if (e.key === "Enter" || (!fromInput && e.key === "o")) {
      const h = hits[sel]
      if (h) openSafe(h.url)
    } else if (e.key === "Escape") input.current?.blur()
    else return
    e.preventDefault()
  }

  return (
    <div className="p-3" onKeyDown={onKeyDown}>
      <div className="flex items-center gap-2">
        <input
          ref={input}
          value={query}
          onChange={(e) => setQuery(e.target.value)}
          placeholder="Search your trusted sites"
          className="w-full border border-neutral-700 bg-neutral-900 px-2 py-1 outline-none focus:border-neutral-400"
        />
        <span className="shrink-0 whitespace-nowrap text-right tabular-nums text-neutral-500">
          {searchMs !== null && `${hits.length} ${hits.length === 1 ? "result" : "results"} · ${searchMs.toFixed(0)} ms`}
        </span>
      </div>
      {!query.trim() && (
        <p className="mt-2 text-neutral-500"><Hints items={[["/", "focus"], ["↑ ↓", "select"], ["enter", "open"]]} /></p>
      )}
      <ol ref={list} tabIndex={-1} className="mt-2">
        {hits.map((h, i) => (
          <li
            key={h.id}
            onClick={() => setSel(i)}
            onDoubleClick={() => openSafe(h.url)}
            className={`border-l-2 px-2 py-1 ${i === sel ? "border-ok bg-neutral-900" : "border-transparent"}`}
          >
            <div className="flex gap-2">
              <span className="truncate text-neutral-100">{h.title || h.url}</span>
              <span className="shrink-0 text-ok">{h.domain}</span>
            </div>
            <div className="line-clamp-2 text-neutral-400">
              {snippetParts(h.snippet).map(([t, m], j) =>
                m ? <mark key={j} className="bg-ok/20 text-neutral-100">{t}</mark> : <span key={j}>{t}</span>,
              )}
            </div>
          </li>
        ))}
        {query.trim() && hits.length === 0 && <li className="px-2 py-1 text-neutral-500">no matches</li>}
      </ol>
    </div>
  )
}

function DomainsTab() {
  const { domains, loadDomains, addDomain, toggleBlocked, nudgeWeight, remove } = useTruth()
  const [sel, setSel] = useState(0)
  const [armed, setArmed] = useState<number | null>(null) // id pending delete confirmation
  const [draft, setDraft] = useState("")
  const addInput = useRef<HTMLInputElement>(null)
  const table = useRef<HTMLTableSectionElement>(null)

  useEffect(() => {
    void loadDomains()
    const un = listen(LIBRARY_EVENT, () => void loadDomains())
    return () => void un.then((f) => f())
  }, [loadDomains])
  useEffect(() => {
    table.current?.children[sel]?.scrollIntoView({ block: "nearest" })
  }, [sel])

  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (isTypingTarget(e.target) || e.metaKey || e.ctrlKey || e.altKey) return
      const d = domains[sel]
      let handled = true
      switch (e.key) {
        case "j": case "ArrowDown": setSel((i) => clampIndex(i + 1, domains.length)); break
        case "k": case "ArrowUp": setSel((i) => clampIndex(i - 1, domains.length)); break
        case "a": addInput.current?.focus(); break
        case "b": if (d) void toggleBlocked(d); break
        case "+": case "=": if (d) void nudgeWeight(d, 0.5); break
        case "-": if (d) void nudgeWeight(d, -0.5); break
        case "x":
          if (!d) break
          if (armed === d.id) { void remove(d); setArmed(null) } else setArmed(d.id)
          break
        default: handled = false
      }
      if (handled) e.preventDefault()
      if (e.key !== "x") setArmed(null)
    }
    window.addEventListener("keydown", onKey)
    return () => window.removeEventListener("keydown", onKey)
  }, [domains, sel, armed, toggleBlocked, nudgeWeight, remove])

  return (
    <div className="p-3">
      <form
        className="flex gap-2"
        onSubmit={(e) => {
          e.preventDefault()
          void addDomain(draft).then((ok) => ok && setDraft(""))
        }}
      >
        <input
          ref={addInput}
          value={draft}
          onChange={(e) => setDraft(e.target.value)}
          onKeyDown={(e) => e.key === "Escape" && e.currentTarget.blur()}
          placeholder="a: add domain or URL, enter to save"
          className="w-80 border border-neutral-700 bg-neutral-900 px-2 py-1 outline-none focus:border-neutral-400"
        />
        <span className="self-center text-neutral-500"><Hints items={[["j k", "move"], ["b", "block"], ["+ -", "weight"], ["x x", "delete"]]} /></span>
      </form>
      <table className="mt-2 w-full border-collapse">
        <thead className="text-left text-neutral-500">
          <tr>
            <th className="px-2 font-normal">domain</th><th className="font-normal">source</th>
            <th className="text-right font-normal">weight</th><th className="text-right font-normal">pages</th>
            <th className="px-2 text-right font-normal">since</th>
          </tr>
        </thead>
        <tbody ref={table}>
          {domains.map((d, i) => (
            <tr
              key={d.id}
              onClick={() => setSel(i)}
              className={`${i === sel ? "bg-neutral-900" : ""} ${d.blocked ? "text-neutral-500 line-through" : ""}`}
            >
              <td className={`border-l-2 px-2 ${i === sel ? "border-ok" : "border-transparent"}`}>
                {d.domain}
                {armed === d.id && <span className="ml-2 text-bad no-underline">press x again to delete</span>}
              </td>
              <td>{d.source}</td>
              <td className="text-right">{d.trust_weight.toFixed(1)}</td>
              <td className="text-right">{d.page_count}</td>
              <td className="px-2 text-right">{d.first_seen_year ?? ""}</td>
            </tr>
          ))}
        </tbody>
      </table>
    </div>
  )
}

function BridgeFooter() {
  const [s, setS] = useState<BridgeStatus | null>(null)
  useEffect(() => {
    api.bridgeStatus().then(setS, () => setS(null))
  }, [])
  return (
    <footer className="truncate border-t border-neutral-800 px-3 py-1 text-neutral-500">
      extension bridge: {s?.host_path ? `host at ${s.host_path}` : "host binary missing (run pnpm dev from repo root)"}
      {s && s.manifests.length > 0 && ` · registered in ${s.manifests.length} ${s.manifests.length === 1 ? "browser" : "browsers"}`}
    </footer>
  )
}
