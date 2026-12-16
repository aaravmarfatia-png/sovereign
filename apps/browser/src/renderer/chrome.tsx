// The browser's own chrome: tab strip and toolbar (address bar, Sovereign badges).

import { StrictMode, useEffect, useRef, useState } from "react"
import { createRoot } from "react-dom/client"

import "./index.css"
import { bridge, type BrowserState } from "./bridge"

const PILLARS: Array<{ id: string; label: string; key: string }> = [
  { id: "truth", label: "Lens", key: "⇧⌘1" },
  { id: "subkill", label: "SubKill", key: "⇧⌘2" },
  { id: "vault", label: "Vault", key: "⇧⌘3" },
  { id: "notes", label: "Notes", key: "⇧⌘4" },
  { id: "focus", label: "Focus", key: "⇧⌘5" },
]

const NEW_TAB = "sovereign://app/newtab.html"
const shownUrl = (url: string) => (url.startsWith(NEW_TAB) ? "" : url.startsWith("sovereign://app/blocked.html") ? "Blocked by Focus Shield" : url)

function Chrome() {
  const [s, setS] = useState<BrowserState | null>(null)
  const [text, setText] = useState("")
  const [editing, setEditing] = useState(false)
  const input = useRef<HTMLInputElement>(null)
  const b = bridge()
  const mac = b.platform === "darwin"

  useEffect(() => {
    void b.invoke<BrowserState>("browser_state").then(setS)
    const offs = [
      b.on("browser-state", (p) => setS(p as BrowserState)),
      b.on("focus-omnibox", () => {
        setEditing(true)
        input.current?.focus()
        input.current?.select()
      }),
    ]
    return () => offs.forEach((f) => f())
  }, [])

  const active = s?.tabs.find((t) => t.id === s.activeId)
  useEffect(() => {
    if (!editing) setText(shownUrl(active?.url ?? ""))
  }, [active?.url, editing])

  const go = () => {
    void b.invoke("tab_navigate", { input: text })
    setEditing(false)
    input.current?.blur()
  }

  if (!s) return null
  const status = s.toast ?? active?.error ?? null

  return (
    <div className="flex h-full flex-col border-b border-neutral-800">
      {/* Tab strip */}
      <div className={`drag flex h-9 items-end gap-px pr-2 ${mac ? "pl-20" : "pl-2"}`}>
        {s.tabs.map((t) => (
          <div
            key={t.id}
            onMouseDown={(e) => e.button === 0 && void b.invoke("tab_activate", { id: t.id })}
            onAuxClick={(e) => e.button === 1 && void b.invoke("tab_close", { id: t.id })}
            title={t.title}
            className={`nodrag group flex h-8 min-w-0 max-w-56 flex-1 cursor-default items-center gap-1.5 rounded-t px-2 ${
              t.id === s.activeId ? "bg-neutral-800 text-neutral-100" : "text-neutral-500 hover:bg-neutral-900"
            }`}
          >
            {t.loading ? (
              <span className="w-3.5 shrink-0 text-center text-neutral-500">·</span>
            ) : t.favicon ? (
              <img src={t.favicon} alt="" className="h-3.5 w-3.5 shrink-0" />
            ) : (
              <span className="w-3.5 shrink-0 text-center text-neutral-600">○</span>
            )}
            <span className="min-w-0 flex-1 truncate">{t.url.startsWith(NEW_TAB) ? "New Tab" : t.title || t.url}</span>
            <button
              aria-label="Close tab"
              onMouseDown={(e) => e.stopPropagation()}
              onClick={() => void b.invoke("tab_close", { id: t.id })}
              className="shrink-0 px-0.5 text-neutral-600 hover:text-neutral-200"
            >
              ×
            </button>
          </div>
        ))}
        <button aria-label="New tab" title="New tab (⌘T)" onClick={() => void b.invoke("tab_new")} className="nodrag h-8 px-2 text-neutral-500 hover:text-neutral-200">
          +
        </button>
        <div className="min-w-4 flex-1" />
        {status && <span className="nodrag mb-2 max-w-96 truncate text-xs text-amber-400" title={status}>{status}</span>}
      </div>

      {/* Toolbar */}
      <div className="flex h-[42px] items-center gap-1 bg-neutral-800 px-2">
        <Btn label="Back (⌘[)" disabled={!s.canBack} onClick={() => void b.invoke("tab_back")}>←</Btn>
        <Btn label="Forward (⌘])" disabled={!s.canForward} onClick={() => void b.invoke("tab_forward")}>→</Btn>
        {active?.loading ? (
          <Btn label="Stop" onClick={() => void b.invoke("tab_stop")}>✕</Btn>
        ) : (
          <Btn label="Reload (⌘R)" onClick={() => void b.invoke("tab_reload")}>↻</Btn>
        )}

        <div className="mx-1 flex h-7 min-w-0 flex-1 items-center gap-2 rounded bg-neutral-950 px-2 focus-within:outline focus-within:outline-1 focus-within:outline-neutral-500">
          {s.trusted && !editing && (
            <span title="Trusted by Truth Lens: this site is in your verified-human index" className="shrink-0 text-xs text-green-500">
              ✓ trusted
            </span>
          )}
          <input
            ref={input}
            value={text}
            spellCheck={false}
            placeholder="Search or enter address"
            onFocus={(e) => {
              setEditing(true)
              e.currentTarget.select()
            }}
            onBlur={() => setEditing(false)}
            onChange={(e) => setText(e.target.value)}
            onKeyDown={(e) => {
              if (e.key === "Enter") go()
              else if (e.key === "Escape") {
                setText(shownUrl(active?.url ?? ""))
                setEditing(false)
                e.currentTarget.blur()
              }
            }}
            className="min-w-0 flex-1 bg-transparent text-neutral-100 outline-none placeholder:text-neutral-600"
          />
        </div>

        {s.subscription && (
          <button
            title={`You track ${s.subscription.service} in SubKill. Open it to cancel.`}
            onClick={() => void b.invoke("panel_toggle", { pillar: "subkill" })}
            className="shrink-0 rounded border border-red-900 px-2 py-0.5 text-xs text-red-300 hover:bg-red-950"
          >
            Cancel {s.subscription.service}?
          </button>
        )}
        {s.focusActive && (
          <button title="Focus Shield is up" onClick={() => void b.invoke("panel_toggle", { pillar: "focus" })} className="shrink-0 px-1 text-xs text-amber-400">
            ● focus
          </button>
        )}
        <div className="ml-1 flex shrink-0 items-center">
          {PILLARS.map((p) => (
            <button
              key={p.id}
              title={`${p.label} (${p.key})`}
              onClick={() => void b.invoke("panel_toggle", { pillar: p.id })}
              className={`px-1.5 py-0.5 text-xs ${s.panelOpen && s.panelPillar === p.id ? "text-neutral-100" : "text-neutral-500 hover:text-neutral-300"}`}
            >
              {p.label}
            </button>
          ))}
          <Btn label="Sidebar (⇧⌘S)" onClick={() => void b.invoke("panel_toggle")}>{s.panelOpen ? "⇥" : "⇤"}</Btn>
        </div>
      </div>
    </div>
  )
}

function Btn({ label, disabled, onClick, children }: { label: string; disabled?: boolean; onClick: () => void; children: React.ReactNode }) {
  return (
    <button
      aria-label={label}
      title={label}
      disabled={disabled}
      onClick={onClick}
      className="h-7 w-7 shrink-0 rounded text-neutral-300 hover:bg-neutral-700 disabled:text-neutral-600 disabled:hover:bg-transparent"
    >
      {children}
    </button>
  )
}

const root = document.getElementById("root")
if (root) createRoot(root).render(<StrictMode><Chrome /></StrictMode>)
