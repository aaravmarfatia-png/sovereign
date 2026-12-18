import { listen } from "@tauri-apps/api/event"
import { useCallback, useEffect, useRef, useState } from "react"

import {
  errorMessage,
  isTypingTarget,
  money,
  parseMoney,
  subkillApi,
  SUBKILL_EVENT,
  LIBRARY_EVENT,
  type BillingCycle,
  type CancellationJob,
  type Savings,
  type SubscriptionView,
} from "@/lib/ipc"
import { Hints } from "@/lib/Keys"

const field = "border border-neutral-700 bg-neutral-900 px-2 py-0.5 outline-none focus:border-neutral-400"
const CYCLES: BillingCycle[] = ["monthly", "yearly", "quarterly", "weekly", "unknown"]
const clamp = (i: number, n: number) => (n === 0 ? 0 : Math.max(0, Math.min(n - 1, i)))

const jobColor: Record<CancellationJob["status"], string> = {
  queued: "text-neutral-400",
  running: "text-warn",
  needs_user: "text-warn",
  succeeded: "text-ok",
  failed: "text-bad",
}

function jobLabel(j: CancellationJob | null): string {
  if (!j) return ""
  const step = j.status === "running" && j.current_step ? ` · ${j.current_step}` : ""
  return `${j.dry_run ? "dry-run " : ""}${j.status.replace("_", " ")}${step}`
}

export function SubKill() {
  const [subs, setSubs] = useState<SubscriptionView[]>([])
  const [savings, setSavings] = useState<Savings | null>(null)
  const [sel, setSel] = useState(0)
  const [armed, setArmed] = useState<string | null>(null) // pending delete or real cancel, "del:<id>" | "run:<id>"
  const [adding, setAdding] = useState(false)
  const [credsFor, setCredsFor] = useState<SubscriptionView | null>(null)
  const [error, setError] = useState<string | null>(null)
  const body = useRef<HTMLTableSectionElement>(null)

  const reload = useCallback(async () => {
    try {
      const [l, s] = await Promise.all([subkillApi.list(), subkillApi.savings()])
      setSubs(l)
      setSavings(s)
      setError(null)
    } catch (e) {
      setError(errorMessage(e))
    }
  }, [])

  useEffect(() => {
    void reload()
    const un = listen<CancellationJob>(SUBKILL_EVENT, (ev) => {
      const job = ev.payload
      setSubs((xs) => xs.map((x) => (x.id === job.subscription_id ? { ...x, last_job: job } : x)))
      if (job.status === "succeeded" || job.status === "failed" || job.status === "needs_user") void reload()
    })
    const unLib = listen(LIBRARY_EVENT, () => void reload())
    return () => {
      void un.then((f) => f())
      void unLib.then((f) => f())
    }
  }, [reload])

  useEffect(() => {
    body.current?.children[sel]?.scrollIntoView({ block: "nearest" })
  }, [sel])

  const act = useCallback(
    async (f: () => Promise<unknown>) => {
      try {
        await f()
        await reload()
      } catch (e) {
        setError(errorMessage(e))
      }
    },
    [reload],
  )

  useEffect(() => {
    if (adding || credsFor) return
    const onKey = (e: KeyboardEvent) => {
      if (isTypingTarget(e.target) || e.metaKey || e.ctrlKey || e.altKey) return
      const s = subs[sel]
      const job = s?.last_job ?? null
      let handled = true
      let keepArmed = false
      switch (e.key) {
        case "j": case "ArrowDown": setSel((i) => clamp(i + 1, subs.length)); break
        case "k": case "ArrowUp": setSel((i) => clamp(i - 1, subs.length)); break
        case "a": setAdding(true); break
        case "p": if (s) setCredsFor(s); break
        case "d": if (s) void act(() => subkillApi.cancel(s.id, true, false)); break
        case "h": if (s) void act(() => subkillApi.cancel(s.id, false, true)); break
        case "c":
          if (!s) break
          if (armed === `run:${s.id}`) { void act(() => subkillApi.cancel(s.id, false, false)); setArmed(null) }
          else { setArmed(`run:${s.id}`); keepArmed = true }
          break
        case "y": if (job?.status === "needs_user") void act(() => subkillApi.resolve(job.id, true)); break
        case "n": if (job?.status === "needs_user") void act(() => subkillApi.resolve(job.id, false)); break
        case "x":
          if (!s) break
          if (armed === `del:${s.id}`) { void act(() => subkillApi.remove(s.id)); setArmed(null) }
          else { setArmed(`del:${s.id}`); keepArmed = true }
          break
        default: handled = false
      }
      if (handled) e.preventDefault()
      if (!keepArmed) setArmed(null)
    }
    window.addEventListener("keydown", onKey)
    return () => window.removeEventListener("keydown", onKey)
  }, [subs, sel, armed, adding, credsFor, act])

  const cur = subs[sel]
  return (
    <div className="flex h-full flex-col">
      <nav className="flex min-h-10 flex-wrap items-center gap-x-4 gap-y-1 border-b border-neutral-800 px-3 py-2 text-neutral-500">
        <span className="text-neutral-300">SubKill</span>
        <Hints items={[["a", "add"], ["p", "password"], ["d", "dry run"], ["c c", "cancel"], ["h", "watch it (CAPTCHA, 2FA)"], ["y n", "finished by hand?"], ["x x", "delete"]]} />
        {error && <span className="ml-auto truncate text-bad">{error}</span>}
      </nav>
      {credsFor && <CredsForm sub={credsFor} onDone={(ok) => { setCredsFor(null); if (ok) void reload() }} onError={setError} />}
      {adding && <AddForm onDone={(ok) => { setAdding(false); if (ok) void reload() }} onError={setError} />}
      <div className="min-h-0 flex-1 overflow-auto p-3">
        <table className="w-full border-collapse tabular-nums [&_td]:px-2 [&_th]:px-2">
          <thead className="text-left text-neutral-500">
            <tr>
              <th className="font-normal">service</th><th className="font-normal">account</th>
              <th className="text-right font-normal">amount</th><th className="font-normal">cycle</th>
              <th className="font-normal">script</th><th className="font-normal">status</th><th className="font-normal">last run</th>
            </tr>
          </thead>
          <tbody ref={body}>
            {subs.map((s, i) => (
              <tr key={s.id} onClick={() => setSel(i)} className={`${i === sel ? "bg-neutral-900" : ""} ${s.status === "cancelled" ? "text-neutral-500" : ""}`}>
                <td className={`border-l-2 ${i === sel ? "border-ok" : "border-transparent"}`}>
                  {s.service_name}
                  {armed === `del:${s.id}` && <span className="ml-2 text-bad">x again to delete</span>}
                  {armed === `run:${s.id}` && <span className="ml-2 text-warn">c again to really cancel</span>}
                </td>
                <td>{s.username_hint}</td>
                <td className="text-right">{money(s.amount_minor, s.currency)}</td>
                <td>{s.billing_cycle}</td>
                <td>{s.script_id}</td>
                <td>{s.status.replace("_", " ")}</td>
                <td className={s.last_job ? jobColor[s.last_job.status] : ""}>{jobLabel(s.last_job)}</td>
              </tr>
            ))}
            {subs.length === 0 && <tr><td colSpan={7} className="px-2 py-1 text-neutral-500">no subscriptions yet: press a to add one</td></tr>}
          </tbody>
        </table>
        {cur?.last_job?.detail && (
          <p className={`mt-3 px-2 ${jobColor[cur.last_job.status]}`}>
            {cur.service_name}: {cur.last_job.detail}
            {cur.last_job.status === "needs_user" && <span className="text-neutral-400"> · did you finish it by hand? y / n</span>}
          </p>
        )}
        {cur?.last_job?.evidence_path && <p className="px-2 text-neutral-500">evidence: {cur.last_job.evidence_path}</p>}
      </div>
      <footer className="border-t border-neutral-800 px-3 py-1 text-neutral-500">
        saved over the next 12 months:{" "}
        {savings && savings.totals.length > 0
          ? savings.totals.map((t, i) => (
              <span key={t.currency}>
                {i > 0 && " · "}
                <span className="tabular-nums text-ok">{money(t.saved_minor, t.currency)}</span> from {t.cancellations}{" "}
                {t.cancellations === 1 ? "cancellation" : "cancellations"}
              </span>
            ))
          : "nothing yet"}
        <span className="ml-3 text-neutral-500">kept on this computer only</span>
      </footer>
    </div>
  )
}

function AddForm({ onDone, onError }: { onDone: (ok: boolean) => void; onError: (e: string) => void }) {
  const [scripts, setScripts] = useState<Array<[string, string]>>([["generic", "Generic (auto-detect)"]])
  const [f, setF] = useState({
    service_name: "", login_url: "https://", billing_url: "", username: "", password: "",
    amount: "", currency: "USD", billing_cycle: "monthly" as BillingCycle, next_renewal: "", script_id: "generic",
  })
  const first = useRef<HTMLInputElement>(null)
  useEffect(() => {
    first.current?.focus()
    subkillApi.scripts().then(setScripts, () => {})
  }, [])
  const set = (k: keyof typeof f) => (e: React.ChangeEvent<HTMLInputElement | HTMLSelectElement>) => setF({ ...f, [k]: e.target.value })

  const submit = async (e: React.FormEvent) => {
    e.preventDefault()
    const amount_minor = parseMoney(f.amount)
    if (amount_minor === undefined) return onError("amount must look like 12.99")
    try {
      await subkillApi.add({
        service_name: f.service_name,
        login_url: f.login_url.trim(),
        billing_url: f.billing_url.trim() || null,
        username: f.username,
        password: f.password,
        amount_minor,
        currency: f.currency,
        billing_cycle: f.billing_cycle,
        next_renewal: f.next_renewal || null,
        script_id: f.script_id,
      })
      setF((x) => ({ ...x, password: "" }))
      onDone(true)
    } catch (err) {
      onError(errorMessage(err))
    }
  }

  return (
    <form onSubmit={submit} onKeyDown={(e) => e.key === "Escape" && onDone(false)} className="grid grid-cols-[8rem_1fr] gap-x-3 gap-y-1 border-b border-neutral-800 p-3">
      <label>service</label><input ref={first} className={field} value={f.service_name} onChange={set("service_name")} placeholder="The New York Times" />
      <label>login URL</label><input className={field} value={f.login_url} onChange={set("login_url")} />
      <label>billing URL</label><input className={field} value={f.billing_url} onChange={set("billing_url")} placeholder="optional: skips discovery" />
      <label>username</label><input className={field} value={f.username} onChange={set("username")} autoComplete="off" />
      <label>password</label><input className={field} type="password" value={f.password} onChange={set("password")} autoComplete="off" />
      <label>amount</label>
      <div className="flex gap-2">
        <input className={`${field} w-28`} value={f.amount} onChange={set("amount")} placeholder="17.00" />
        <input className={`${field} w-16`} value={f.currency} onChange={set("currency")} maxLength={3} />
        <select className={field} value={f.billing_cycle} onChange={set("billing_cycle")}>{CYCLES.map((c) => <option key={c}>{c}</option>)}</select>
        <input className={field} type="date" value={f.next_renewal} onChange={set("next_renewal")} title="next renewal" />
      </div>
      <label>script</label>
      <select className={`${field} w-64`} value={f.script_id} onChange={set("script_id")}>
        {scripts.map(([id, name]) => <option key={id} value={id}>{name}</option>)}
      </select>
      <span />
      <span className="flex gap-3 text-neutral-500"><Hints items={[["enter", "save"], ["esc", "close"]]} /> the password goes to your OS keychain, never to disk</span>
    </form>
  )
}

/** Re-enter the login on this computer (passwords never sync; each computer keeps its own keychain entry). */
function CredsForm({ sub, onDone, onError }: { sub: SubscriptionView; onDone: (ok: boolean) => void; onError: (e: string) => void }) {
  const [username, setUsername] = useState("")
  const [password, setPassword] = useState("")
  const [has, setHas] = useState<boolean | null>(null)
  useEffect(() => {
    subkillApi.hasCredentials(sub.id).then(setHas, () => setHas(null))
  }, [sub.id])
  const submit = async (e: React.FormEvent) => {
    e.preventDefault()
    try {
      await subkillApi.setCredentials(sub.id, username, password)
      setPassword("")
      onDone(true)
    } catch (err) {
      onError(errorMessage(err))
    }
  }
  return (
    <form onSubmit={submit} onKeyDown={(e) => e.key === "Escape" && onDone(false)} className="flex flex-wrap items-center gap-2 border-b border-neutral-800 p-3">
      <span className="text-neutral-300">{sub.service_name}</span>
      <span className="text-neutral-500">{has === false ? "no password on this computer yet" : has ? "replace saved login" : ""}</span>
      <input autoFocus className={field} placeholder="username" value={username} onChange={(e) => setUsername(e.target.value)} autoComplete="off" />
      <input className={field} type="password" placeholder="password" value={password} onChange={(e) => setPassword(e.target.value)} autoComplete="off" />
      <button className="border border-neutral-700 px-2">save to keychain</button>
      <span className="text-neutral-500">esc cancels</span>
    </form>
  )
}
