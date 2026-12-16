// Focus Shield settings in the sidebar. Loosening the shield while it is up is
// refused by the main process; tightening always works.

import { useEffect, useState } from "react"

import { normalizeSite, type FocusConfig } from "../../../extension/lib/focus"
import { bridge } from "./bridge"

type FocusState = { config: FocusConfig; active: boolean; bypassUntil: number | null }
type FocusResult = { ok: true; state: FocusState } | { ok: false; error: string; state: FocusState }

const DAYS = ["Sun", "Mon", "Tue", "Wed", "Thu", "Fri", "Sat"]

export function FocusView() {
  const b = bridge()
  const [st, setSt] = useState<FocusState | null>(null)
  const [draft, setDraft] = useState<FocusConfig | null>(null)
  const [site, setSite] = useState("")
  const [msg, setMsg] = useState<string | null>(null)

  const load = async () => {
    const r = await b.invoke<FocusResult>("focus_state")
    setSt(r.state)
    setDraft(r.state.config)
  }
  useEffect(() => {
    void load()
    return b.on("focus-changed", () => void load())
  }, [])

  const save = async (next: FocusConfig) => {
    const r = await b.invoke<FocusResult>("focus_save", { config: next })
    setSt(r.state)
    setDraft(r.state.config)
    setMsg(r.ok ? "saved" : r.error)
  }

  if (!st || !draft) return null
  const bypass = st.bypassUntil && st.bypassUntil > Date.now() ? new Date(st.bypassUntil) : null

  return (
    <div className="h-full overflow-auto p-3">
      <p className={st.active ? "text-amber-400" : "text-neutral-500"}>
        {st.active
          ? "● Shield is up. Blocked sites need a 100-character typed challenge."
          : bypass
            ? `Unlocked until ${bypass.toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" })}.`
            : "Shield is down (outside focus hours or turned off)."}
      </p>
      <p className="mt-1 text-xs text-neutral-600">Enforced by the browser's network layer. There is no extension to remove.</p>

      <label className="mt-4 flex items-center gap-2">
        <input type="checkbox" checked={draft.enabled} onChange={(e) => void save({ ...draft, enabled: e.target.checked })} />
        Focus Shield on
      </label>

      <h2 className="mt-4 text-neutral-100">focus hours</h2>
      <div className="mt-1 flex flex-wrap gap-1">
        {DAYS.map((d, i) => (
          <button
            key={d}
            onClick={() => {
              const days = draft.days.includes(i) ? draft.days.filter((x) => x !== i) : [...draft.days, i]
              void save({ ...draft, days })
            }}
            className={`rounded border px-1.5 ${draft.days.includes(i) ? "border-neutral-400 text-neutral-100" : "border-neutral-800 text-neutral-600"}`}
          >
            {d}
          </button>
        ))}
      </div>
      <div className="mt-2 flex items-center gap-2">
        <input type="time" value={draft.start} onChange={(e) => setDraft({ ...draft, start: e.target.value })} onBlur={() => void save(draft)} className="bg-neutral-900 px-1" />
        to
        <input type="time" value={draft.end} onChange={(e) => setDraft({ ...draft, end: e.target.value })} onBlur={() => void save(draft)} className="bg-neutral-900 px-1" />
      </div>
      <label className="mt-2 flex items-center gap-2">
        unlock for
        <input
          type="number"
          min={1}
          max={120}
          value={draft.unlockMinutes}
          onChange={(e) => setDraft({ ...draft, unlockMinutes: Number(e.target.value) })}
          onBlur={() => void save(draft)}
          className="w-16 bg-neutral-900 px-1"
        />
        min after a solved challenge
      </label>

      <h2 className="mt-4 text-neutral-100">blocked sites</h2>
      <form
        className="mt-1 flex gap-1"
        onSubmit={(e) => {
          e.preventDefault()
          const s = normalizeSite(site)
          if (!s) return setMsg("that isn't a site name")
          setSite("")
          if (!draft.sites.includes(s)) void save({ ...draft, sites: [...draft.sites, s] })
        }}
      >
        <input value={site} onChange={(e) => setSite(e.target.value)} placeholder="reddit.com" className="min-w-0 flex-1 bg-neutral-900 px-1" />
        <button className="px-2 text-neutral-300">add</button>
      </form>
      <ul className="mt-2">
        {draft.sites.map((s) => (
          <li key={s} className="flex justify-between py-0.5">
            <span>{s}</span>
            <button onClick={() => void save({ ...draft, sites: draft.sites.filter((x) => x !== s) })} className="text-neutral-600 hover:text-neutral-300">
              remove
            </button>
          </li>
        ))}
      </ul>
      {msg && <p className="mt-3 text-amber-400">{msg}</p>}
    </div>
  )
}
