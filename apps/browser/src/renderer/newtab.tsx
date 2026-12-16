// New tab page: search your verified-human index as you type; Enter searches the web.

import { StrictMode, useEffect, useRef, useState } from "react"
import { createRoot } from "react-dom/client"

import "./index.css"
import { bridge } from "./bridge"

type Hit = { id: number; url: string; title: string; domain: string; snippet: string }
type Savings = { totals: { currency: string; saved_minor: number; cancellations: number }[] }
type FocusResult = { state: { active: boolean } }

function parts(snippet: string): Array<[string, boolean]> {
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

function NewTab() {
  const b = bridge()
  const [q, setQ] = useState("")
  const [hits, setHits] = useState<Hit[]>([])
  const [sel, setSel] = useState(-1)
  const [status, setStatus] = useState<string[]>([])
  const input = useRef<HTMLInputElement>(null)

  useEffect(() => {
    input.current?.focus()
    void (async () => {
      const out: string[] = []
      try {
        const f = await b.invoke<FocusResult>("focus_state")
        out.push(f.state.active ? "● Focus Shield up" : "Focus Shield down")
      } catch {
        // ignore
      }
      try {
        const s = await b.invoke<Savings>("subkill_savings")
        for (const t of s.totals) {
          out.push(`SubKill saved ${new Intl.NumberFormat(undefined, { style: "currency", currency: t.currency }).format(t.saved_minor / 100)}`)
        }
      } catch {
        // core offline: the status line just stays short
      }
      setStatus(out)
    })()
  }, [])

  useEffect(() => {
    const text = q.trim()
    if (text.length < 2) {
      setHits([])
      return
    }
    let live = true
    const t = setTimeout(() => {
      b.invoke<Hit[]>("truth_search", { q: text, limit: 8 }).then(
        (h) => live && (setHits(h), setSel(-1)),
        () => live && setHits([]),
      )
    }, 120)
    return () => {
      live = false
      clearTimeout(t)
    }
  }, [q])

  const go = (input: string) => void b.invoke("tab_navigate", { input })

  return (
    <div className="mx-auto flex min-h-full max-w-2xl flex-col px-4 pt-[18vh]">
      <h1 className="text-lg text-neutral-100">Sovereign</h1>
      <p className="text-neutral-600">Search your verified-human index as you type. Enter searches the web.</p>
      <input
        ref={input}
        value={q}
        spellCheck={false}
        placeholder="Search or enter address"
        onChange={(e) => setQ(e.target.value)}
        onKeyDown={(e) => {
          if (e.key === "ArrowDown") {
            e.preventDefault()
            setSel((s) => Math.min(hits.length - 1, s + 1))
          } else if (e.key === "ArrowUp") {
            e.preventDefault()
            setSel((s) => Math.max(-1, s - 1))
          } else if (e.key === "Enter") {
            const h = hits[sel]
            go(h ? h.url : q)
          }
        }}
        className="mt-4 w-full rounded border border-neutral-700 bg-neutral-900 px-3 py-2 text-base text-neutral-100 outline-none placeholder:text-neutral-600 focus:border-neutral-500"
      />
      {hits.length > 0 && (
        <section className="mt-3">
          <h2 className="text-xs text-green-500">Verified Human Results · local</h2>
          <ol className="mt-1">
            {hits.map((h, i) => (
              <li key={h.id}>
                <a
                  href={h.url}
                  onClick={(e) => {
                    e.preventDefault()
                    go(h.url)
                  }}
                  className={`block rounded px-2 py-1.5 ${i === sel ? "bg-neutral-800" : "hover:bg-neutral-900"}`}
                >
                  <span className="text-neutral-100">{h.title || h.url}</span> <span className="text-xs text-green-600">{h.domain}</span>
                  <span className="block truncate text-xs text-neutral-500">
                    {parts(h.snippet).map(([t, m], j) => (m ? <mark key={j} className="bg-green-950 text-neutral-200">{t}</mark> : <span key={j}>{t}</span>))}
                  </span>
                </a>
              </li>
            ))}
          </ol>
        </section>
      )}
      <div className="flex-1" />
      <p className="py-6 text-xs text-neutral-600">{status.join(" · ")}</p>
    </div>
  )
}

const root = document.getElementById("root")
if (root) createRoot(root).render(<StrictMode><NewTab /></StrictMode>)
