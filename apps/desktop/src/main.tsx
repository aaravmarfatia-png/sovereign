import { StrictMode, useEffect, useState, type ReactNode } from "react"
import { createRoot } from "react-dom/client"

import "./index.css"
import { Key } from "./lib/Keys"
import { Notes } from "./views/Notes"
import { Settings } from "./views/Settings"
import { SubKill } from "./views/SubKill"
import { TruthLens } from "./views/TruthLens"
import { Vault } from "./views/Vault"

type Pillar = { id: string; label: string; view: () => ReactNode }

const PILLARS: Pillar[] = [
  { id: "truth", label: "Truth Lens", view: () => <TruthLens /> },
  { id: "subkill", label: "SubKill", view: () => <SubKill /> },
  { id: "vault", label: "Life Vault", view: () => <Vault /> },
  { id: "notes", label: "Notes", view: () => <Notes /> },
  { id: "settings", label: "Settings", view: () => <Settings /> },
]

function App() {
  const [active, setActive] = useState(0)

  // ⌘1..⌘9 (Ctrl on Windows/Linux) switch pillars; bare digits stay with each pillar's own tabs.
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (!(e.metaKey || e.ctrlKey) || e.altKey || e.shiftKey) return
      const n = Number(e.key)
      if (Number.isInteger(n) && n >= 1 && n <= PILLARS.length) {
        e.preventDefault()
        setActive(n - 1)
      }
    }
    window.addEventListener("keydown", onKey)
    return () => window.removeEventListener("keydown", onKey)
  }, [])

  const pillar = PILLARS[active] ?? PILLARS[0]
  return (
    <div className="flex h-screen">
      <aside className="flex w-44 shrink-0 flex-col gap-0.5 border-r border-neutral-800 p-2 text-neutral-500">
        {PILLARS.map((p, i) => (
          <button
            key={p.id}
            onClick={() => setActive(i)}
            className={`flex h-8 items-center gap-2 whitespace-nowrap px-2 text-left ${i === active ? "bg-neutral-900 text-neutral-100" : "hover:text-neutral-300"}`}
          >
            <Key k={`⌘${i + 1}`} /> {p.label}
          </button>
        ))}
      </aside>
      <main className="min-w-0 flex-1">{pillar?.view()}</main>
    </div>
  )
}

const root = document.getElementById("root")
if (root) createRoot(root).render(<StrictMode><App /></StrictMode>)
