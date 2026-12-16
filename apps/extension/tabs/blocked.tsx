import { useEffect, useRef, useState } from "react"

import { firstMismatch } from "~lib/focus"
import { focusCall, type FocusState } from "~lib/focusShield"

const page: React.CSSProperties = {
  font: "15px/1.5 ui-monospace, SFMono-Regular, Menlo, monospace",
  background: "#0a0a0a",
  color: "#d4d4d4",
  minHeight: "100vh",
  margin: 0,
  padding: "8vh 10vw",
  boxSizing: "border-box",
}

/** Where the user was going: the redirect rule puts it after the '#'. Only http(s) is honoured. */
function target(): string | null {
  const raw = decodeURIComponent(location.hash.slice(1))
  return /^https?:\/\//i.test(raw) ? raw : null
}

export default function Blocked() {
  const [challenge, setChallenge] = useState("")
  const [typed, setTyped] = useState("")
  const [state, setState] = useState<FocusState | null>(null)
  const [msg, setMsg] = useState("")
  const input = useRef<HTMLTextAreaElement>(null)
  const lastLen = useRef(0) // synchronous length, so fast typing isn't mistaken for a paste
  const dest = target()

  const fresh = async () => {
    const r = await focusCall({ op: "challenge" })
    if (r.ok) {
      setChallenge(r.challenge ?? "")
      setState(r.state)
    } else setMsg(r.error)
    setTyped("")
    lastLen.current = 0
    input.current?.focus()
  }

  useEffect(() => {
    document.title = "Blocked by Focus Shield"
    void fresh()
  }, [])

  const bad = firstMismatch(challenge, typed)

  const submit = async () => {
    const r = await focusCall({ op: "solve", typed })
    if (r.ok) {
      setMsg(`unlocked for ${r.state.config.unlockMinutes} min`)
      if (dest) location.replace(dest)
    } else {
      setMsg(r.error)
      await fresh()
    }
  }

  const host = dest ? new URL(dest).hostname : "this site"
  const active = state?.active ?? true

  return (
    <div style={page}>
      <h1 style={{ fontSize: 18, fontWeight: "normal", color: "#fafafa" }}>{host} is blocked during focus hours.</h1>
      {!active && dest ? (
        <p>
          The shield is down right now. <a href={dest} style={{ color: "#86efac" }}>Continue to {host}</a>
        </p>
      ) : (
        <>
          <p style={{ color: "#a3a3a3" }}>
            To unlock every blocked site for {state?.config.unlockMinutes ?? 10} minutes, type the string below exactly.
            Pasting is disabled. A mistake costs you a new string.
          </p>
          <div
            aria-label="challenge"
            onCopy={(e) => e.preventDefault()}
            onContextMenu={(e) => e.preventDefault()}
            style={{ userSelect: "none", WebkitUserSelect: "none", wordBreak: "break-all", padding: "12px 0", fontSize: 18, letterSpacing: 1 }}
          >
            {[...challenge].map((c, i) => (
              <span key={i} style={{ color: i < typed.length ? (i === bad ? "#f87171" : "#4ade80") : "#e5e5e5" }}>{c}</span>
            ))}
          </div>
          <textarea
            ref={input}
            value={typed}
            rows={4}
            spellCheck={false}
            autoComplete="off"
            onPaste={(e) => e.preventDefault()}
            onDrop={(e) => e.preventDefault()}
            onChange={(e) => {
              // Paste via the context menu or IME tricks: more than one char added at once is refused.
              const v = e.target.value
              if (v.length > lastLen.current + 1) return
              lastLen.current = v.length
              setTyped(v)
            }}
            onKeyDown={(e) => {
              if (e.key === "Enter") {
                e.preventDefault()
                if (typed.length === challenge.length) void submit()
              }
            }}
            style={{ width: "100%", background: "#171717", color: "#fafafa", border: "1px solid #404040", font: "inherit", padding: 8, boxSizing: "border-box" }}
          />
          <p style={{ color: bad >= 0 ? "#f87171" : "#737373" }}>
            {typed.length}/{challenge.length}
            {bad >= 0 ? ` · wrong character at position ${bad + 1}` : typed.length === challenge.length ? " · press enter" : ""}
          </p>
        </>
      )}
      {msg && <p style={{ color: "#fbbf24" }}>{msg}</p>}
      <p style={{ color: "#525252", marginTop: 40 }}>Sovereign Focus Shield runs entirely in your browser. Close this tab and get back to work.</p>
    </div>
  )
}
