// Focus Shield challenge page: type the string exactly (no pasting) to unlock.
// Port of apps/extension/tabs/blocked.tsx; the challenge lives in the main process.

import { StrictMode, useEffect, useRef, useState } from "react"
import { createRoot } from "react-dom/client"

import { firstMismatch, type FocusConfig } from "../../../extension/lib/focus"
import "./index.css"
import { bridge } from "./bridge"

type FocusState = { config: FocusConfig; active: boolean; bypassUntil: number | null }
type FocusResult = { ok: true; state: FocusState; challenge?: string } | { ok: false; error: string; state: FocusState }

/** Where you were going: after the '#'. Only http(s) is honoured. */
function target(): string | null {
  const raw = decodeURIComponent(location.hash.slice(1))
  return /^https?:\/\//i.test(raw) ? raw : null
}

function Blocked() {
  const b = bridge()
  const [challenge, setChallenge] = useState("")
  const [typed, setTyped] = useState("")
  const [state, setState] = useState<FocusState | null>(null)
  const [msg, setMsg] = useState("")
  const input = useRef<HTMLTextAreaElement>(null)
  const lastLen = useRef(0) // synchronous length, so fast typing isn't mistaken for a paste
  const dest = target()

  const fresh = async () => {
    const r = await b.invoke<FocusResult>("focus_challenge")
    if (r.ok) setChallenge(r.challenge ?? "")
    else setMsg(r.error)
    setState(r.state)
    setTyped("")
    lastLen.current = 0
    input.current?.focus()
  }

  useEffect(() => {
    void fresh()
  }, [])

  const bad = firstMismatch(challenge, typed)
  const submit = async () => {
    const r = await b.invoke<FocusResult>("focus_solve", { typed })
    if (r.ok) {
      setMsg(`unlocked for ${r.state.config.unlockMinutes} min`)
      if (dest) location.replace(dest)
    } else {
      setMsg(r.error)
      await fresh()
    }
  }

  let host = "this site"
  try {
    if (dest) host = new URL(dest).hostname
  } catch {
    // keep the generic wording
  }
  const active = state?.active ?? true

  return (
    <div className="min-h-full px-[10vw] py-[8vh] text-[15px]">
      <h1 className="text-lg text-neutral-50">{host} is blocked during focus hours.</h1>
      {!active && dest ? (
        <p className="mt-3">
          The shield is down right now.{" "}
          <a href={dest} className="text-green-300">
            Continue to {host}
          </a>
        </p>
      ) : (
        <>
          <p className="mt-3 text-neutral-400">
            To unlock every blocked site for {state?.config.unlockMinutes ?? 10} minutes, type the string below exactly. Pasting is disabled. A mistake
            costs you a new string.
          </p>
          <div
            aria-label="challenge"
            onCopy={(e) => e.preventDefault()}
            onContextMenu={(e) => e.preventDefault()}
            className="select-none py-3 text-lg tracking-wider break-all"
          >
            {[...challenge].map((c, i) => (
              <span key={i} className={i < typed.length ? (i === bad ? "text-red-400" : "text-green-400") : "text-neutral-200"}>
                {c}
              </span>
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
              // More than one character at once (paste via menu, IME tricks) is refused.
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
            className="w-full border border-neutral-700 bg-neutral-900 p-2 text-neutral-50 outline-none"
          />
          <p className={bad >= 0 ? "text-red-400" : "text-neutral-500"}>
            {typed.length}/{challenge.length}
            {bad >= 0 ? ` · wrong character at position ${bad + 1}` : typed.length === challenge.length ? " · press enter" : ""}
          </p>
        </>
      )}
      {msg && <p className="mt-2 text-amber-400">{msg}</p>}
      <p className="mt-10 text-neutral-600">Sovereign Focus Shield runs entirely on this computer. Close this tab and get back to work.</p>
    </div>
  )
}

const root = document.getElementById("root")
if (root) createRoot(root).render(<StrictMode><Blocked /></StrictMode>)
