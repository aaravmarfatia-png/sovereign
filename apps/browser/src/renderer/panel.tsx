// Sidebar: the desktop app's pillar views, reused unchanged, plus the
// browser-only Focus Shield and browser settings.

import { StrictMode, useEffect, useState, type ReactNode } from "react"
import { createRoot } from "react-dom/client"

import { Notes } from "@/views/Notes"
import { Settings } from "@/views/Settings"
import { SubKill } from "@/views/SubKill"
import { TruthLens } from "@/views/TruthLens"
import { Vault } from "@/views/Vault"

import "./index.css"
import { bridge, type BrowserState } from "./bridge"
import { BrowserSettingsView } from "./BrowserSettings"
import { FocusView } from "./FocusView"

const PILLARS: Array<{ id: string; label: string; view: () => ReactNode }> = [
  { id: "truth", label: "Truth Lens", view: () => <TruthLens /> },
  { id: "subkill", label: "SubKill", view: () => <SubKill /> },
  { id: "vault", label: "Vault", view: () => <Vault /> },
  { id: "notes", label: "Notes", view: () => <Notes /> },
  { id: "focus", label: "Focus", view: () => <FocusView /> },
  {
    id: "settings",
    label: "Settings",
    view: () => (
      <div className="h-full overflow-auto">
        <BrowserSettingsView />
        <Settings />
      </div>
    ),
  },
]

function Panel() {
  const [pillar, setPillar] = useState("truth")
  const b = bridge()

  useEffect(() => {
    void b.invoke<BrowserState>("browser_state").then((s) => setPillar(s.panelPillar))
    return b.on("browser-state", (p) => setPillar((p as BrowserState).panelPillar))
  }, [])

  const current = PILLARS.find((p) => p.id === pillar) ?? PILLARS[0]!
  return (
    <div className="flex h-full flex-col border-l border-neutral-800">
      <nav className="flex shrink-0 flex-wrap gap-1 border-b border-neutral-800 p-1.5 text-neutral-500">
        {PILLARS.map((p) => (
          <button
            key={p.id}
            onClick={() => p.id !== current.id && void b.invoke("panel_toggle", { pillar: p.id })}
            className={`flex h-7 items-center px-2 ${p.id === current.id ? "bg-neutral-900 text-neutral-100" : "hover:text-neutral-300"}`}
          >
            {p.label}
          </button>
        ))}
      </nav>
      {/* Keyed so each pillar mounts fresh, like switching pages in the desktop app. */}
      <main key={current.id} className="min-h-0 flex-1">
        {current.view()}
      </main>
    </div>
  )
}

const root = document.getElementById("root")
if (root) createRoot(root).render(<StrictMode><Panel /></StrictMode>)
