import { useEffect, useState } from "react"

import { normalizeSite, originsFor, type FocusConfig } from "~lib/focus"
import { focusCall, type FocusState } from "~lib/focusShield"

const DAYS = ["Sun", "Mon", "Tue", "Wed", "Thu", "Fri", "Sat"]
const wrap: React.CSSProperties = {
  font: "13px/1.5 ui-monospace, SFMono-Regular, Menlo, monospace",
  background: "#0a0a0a",
  color: "#d4d4d4",
  minHeight: "100vh",
  padding: 24,
  boxSizing: "border-box",
}
const field: React.CSSProperties = { background: "#171717", color: "#fafafa", border: "1px solid #404040", font: "inherit", padding: "2px 6px" }
const btn: React.CSSProperties = { ...field, cursor: "pointer" }

export default function Options() {
  const [st, setSt] = useState<FocusState | null>(null)
  const [draft, setDraft] = useState<FocusConfig | null>(null)
  const [site, setSite] = useState("")
  const [msg, setMsg] = useState("")

  const load = async () => {
    const r = await focusCall({ op: "state" })
    if (r.ok) {
      setSt(r.state)
      setDraft(r.state.config)
    } else setMsg(r.error)
  }
  useEffect(() => {
    void load()
  }, [])

  if (!st || !draft) return <div style={wrap}>loading…</div>

  const save = async (next: FocusConfig) => {
    const r = await focusCall({ op: "save", config: next })
    if (r.ok) {
      setSt(r.state)
      setDraft(r.state.config)
      setMsg("saved")
    } else {
      setMsg(r.error)
      if (r.state) setDraft(r.state.config)
    }
  }

  // permissions.request must run inside the click handler.
  const grantRedirects = async () => {
    const missing = draft.sites.filter((s) => !st.redirectable.includes(s))
    if (missing.length === 0) return
    const ok = await chrome.permissions.request({ origins: missing.flatMap(originsFor) })
    setMsg(ok ? "granted: blocked sites now open the unlock challenge" : "declined: blocked sites show Chrome's plain blocked page")
    await load()
  }

  const addSite = () => {
    const s = normalizeSite(site)
    if (!s) return setMsg("not a valid domain")
    if (draft.sites.includes(s)) return setSite("")
    setSite("")
    void save({ ...draft, sites: [...draft.sites, s] })
  }

  const missingGrant = draft.sites.filter((s) => !st.redirectable.includes(s))

  return (
    <div style={wrap}>
      <h1 style={{ fontSize: 16, fontWeight: "normal", color: "#fafafa" }}>Sovereign · Focus Shield</h1>
      <p style={{ color: st.active ? "#4ade80" : "#a3a3a3" }}>
        {st.active
          ? "Shield is UP. You can add sites or lengthen hours; loosening anything needs the unlock challenge."
          : st.bypassUntil
            ? `Unlocked until ${new Date(st.bypassUntil).toLocaleTimeString()}.`
            : "Shield is down (outside focus hours or disabled)."}
        {st.active && <> <a href={chrome.runtime.getURL("tabs/blocked.html")} style={{ color: "#86efac" }}>unlock…</a></>}
      </p>

      <p>
        <label>
          <input type="checkbox" checked={draft.enabled} onChange={(e) => void save({ ...draft, enabled: e.target.checked })} /> enabled
        </label>
      </p>

      <h2 style={{ fontSize: 13, color: "#fafafa", fontWeight: "normal", marginTop: 20 }}>focus hours</h2>
      <p>
        {DAYS.map((d, i) => (
          <label key={d} style={{ marginRight: 10 }}>
            <input
              type="checkbox"
              checked={draft.days.includes(i)}
              onChange={(e) => setDraft({ ...draft, days: e.target.checked ? [...draft.days, i] : draft.days.filter((x) => x !== i) })}
            />{" "}
            {d}
          </label>
        ))}
      </p>
      <p>
        from <input type="time" style={field} value={draft.start} onChange={(e) => setDraft({ ...draft, start: e.target.value })} /> to{" "}
        <input type="time" style={field} value={draft.end} onChange={(e) => setDraft({ ...draft, end: e.target.value })} />
        {"  "}unlock lasts{" "}
        <input type="number" min={1} max={120} style={{ ...field, width: 60 }} value={draft.unlockMinutes}
          onChange={(e) => setDraft({ ...draft, unlockMinutes: Number(e.target.value) })} /> min · challenge{" "}
        <input type="number" min={100} max={1000} style={{ ...field, width: 70 }} value={draft.challengeLength}
          onChange={(e) => setDraft({ ...draft, challengeLength: Number(e.target.value) })} /> chars{"  "}
        <button style={btn} onClick={() => void save(draft)}>save</button>
      </p>

      <h2 style={{ fontSize: 13, color: "#fafafa", fontWeight: "normal", marginTop: 20 }}>blocked sites (subdomains included)</h2>
      <ul style={{ paddingLeft: 0, listStyle: "none" }}>
        {draft.sites.map((s) => (
          <li key={s}>
            <button style={{ ...btn, marginRight: 8 }} title="remove" onClick={() => void save({ ...draft, sites: draft.sites.filter((x) => x !== s) })}>×</button>
            {s}
            {!st.redirectable.includes(s) && <span style={{ color: "#737373" }}> · hard block (no unlock page)</span>}
          </li>
        ))}
      </ul>
      <p>
        <input style={field} value={site} placeholder="add a domain" onChange={(e) => setSite(e.target.value)} onKeyDown={(e) => e.key === "Enter" && addSite()} />{" "}
        <button style={btn} onClick={addSite}>add</button>
      </p>
      {missingGrant.length > 0 && (
        <p style={{ color: "#a3a3a3" }}>
          To show the unlock challenge instead of Chrome's error page, Sovereign needs permission to redirect these sites.
          It never reads their content. <button style={btn} onClick={() => void grantRedirects()}>grant for {missingGrant.length} site(s)</button>
        </p>
      )}
      {msg && <p style={{ color: "#fbbf24" }}>{msg}</p>}
      <p style={{ color: "#525252", marginTop: 30 }}>Stored only in this browser profile (chrome.storage.local). Nothing is sent anywhere.</p>
    </div>
  )
}
