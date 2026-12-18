import { open } from "@tauri-apps/plugin-dialog"
import { useEffect, useState, type ReactNode } from "react"

import { errorMessage, libraryApi, licenseApi, TIERS, type LibraryInfo, type LicenseStatus } from "@/lib/ipc"

const btn = "border border-neutral-700 px-2 hover:border-neutral-400"

export function Section({ title, children }: { title: string; children: ReactNode }) {
  return (
    <section className="border-b border-neutral-800 px-3 py-2">
      <h2 className="mb-1 text-neutral-300">{title}</h2>
      {children}
    </section>
  )
}

/** Extra sections other pillars contribute (vault, license, focus) are passed in by the shell. */
export function Settings({ extra }: { extra?: ReactNode }) {
  const [lib, setLib] = useState<LibraryInfo | null>(null)
  const [error, setError] = useState<string | null>(null)
  const [busy, setBusy] = useState(false)

  useEffect(() => {
    libraryApi.info().then(setLib, (e) => setError(errorMessage(e)))
  }, [])

  const choose = async () => {
    const dir = await open({ directory: true, title: "Choose where Sovereign keeps your library (e.g. iCloud Drive or Dropbox)" })
    if (typeof dir !== "string") return
    setBusy(true)
    try {
      setLib(await libraryApi.move(dir))
      setError(null)
    } catch (e) {
      setError(errorMessage(e))
    } finally {
      setBusy(false)
    }
  }

  return (
    <div className="h-full overflow-auto">
      <nav className="flex min-h-10 flex-wrap items-center gap-x-4 gap-y-1 border-b border-neutral-800 px-3 py-2 text-neutral-500">
        <span className="text-neutral-300">Settings</span>
        {error && <span className="ml-auto truncate text-bad">{error}</span>}
      </nav>
      <Section title="Library">
        <p className="text-neutral-400">
          Settings, trust list, subscriptions (without passwords), the savings ledger, notes and vault documents live as
          plain JSON and Markdown in one folder. Put it in iCloud Drive or Dropbox to sync between your computers. There is no Sovereign server.
        </p>
        <p className="mt-1 break-all">
          {lib?.dir ?? "…"}
          {lib && <span className="ml-2 text-neutral-500">{lib.synced_by ? `synced by ${lib.synced_by}` : "local only"}{lib.watching ? " · watching for changes" : " · not watching"}</span>}
        </p>
        <button className={`${btn} mt-1`} disabled={busy} onClick={() => void choose()}>
          {busy ? "moving…" : "choose folder…"}
        </button>
        <p className="mt-1 text-neutral-500">Your notes and vault documents are copied there (the old folder is left in place as a backup). If the folder already has a Sovereign library from another computer, its files win.</p>
      </Section>
      <LicenseSection />
      <Section title="Focus Shield">
        <p className="text-neutral-400">
          Focus Shield runs inside the Sovereign browser extension so it can block requests before they load. Open the extension's
          popup and choose settings to set your focus hours and blocked sites. Its settings stay in that browser profile.
        </p>
      </Section>
      <Section title="Privacy">
        <p className="text-neutral-400">
          Sovereign sends no telemetry. The only network traffic is what you start: SubKill's browser visiting your subscription
          site, and the Hacker News / Stack Exchange imports. Passwords live in your OS keychain.
        </p>
      </Section>
      {extra}
    </div>
  )
}

function LicenseSection() {
  const [st, setSt] = useState<LicenseStatus | null>(null)
  const [key, setKey] = useState("")
  const [msg, setMsg] = useState<string | null>(null)
  useEffect(() => {
    licenseApi.status().then(setSt, (e) => setMsg(errorMessage(e)))
  }, [])
  const activate = async (e: React.FormEvent) => {
    e.preventDefault()
    try {
      await licenseApi.activate(key)
      setKey("")
      setSt(await licenseApi.status())
      setMsg("thank you, license activated")
    } catch (err) {
      setMsg(errorMessage(err))
    }
  }
  return (
    <Section title="License">
      {st?.state === "licensed" && (
        <p className="text-ok">
          {TIERS.find((t) => t.id === st.license.tier)?.name ?? st.license.tier} license · {st.license.name} · issued {st.license.issued}{" "}
          <button className="ml-2 text-neutral-500 underline" onClick={() => void licenseApi.remove().then(licenseApi.status).then(setSt)}>remove</button>
        </p>
      )}
      {st?.state === "evaluation" && <p>Evaluation: {st.days_left} {st.days_left === 1 ? "day" : "days"} left, with everything switched on</p>}
      {st?.state === "expired" && (
        <p className="text-warn">
          Evaluation over. Search, notes, Focus Shield, SubKill dry runs and your filed documents keep working.
        </p>
      )}
      <table className="mt-1 text-neutral-400">
        <tbody>
          {TIERS.map((t) => (
            <tr key={t.id} className={st?.state === "licensed" && st.license.tier === t.id ? "text-ok" : ""}>
              <td className="pr-3">{t.name}</td><td className="pr-3">{t.price} once</td><td>{t.adds}</td>
            </tr>
          ))}
        </tbody>
      </table>
      {(st?.state !== "licensed" || st.license.tier !== "pro") && (
        <form onSubmit={activate} className="mt-1 flex gap-2">
          <input value={key} onChange={(e) => setKey(e.target.value)} placeholder="paste your SOV1-… key"
            className="w-full border border-neutral-700 bg-neutral-900 px-2 py-0.5 outline-none focus:border-neutral-400" />
          <button className={btn}>activate</button>
        </form>
      )}
      <p className="mt-1 text-neutral-500">One-time prices, no subscription. To upgrade, paste the new key. Keys are checked on this computer; nothing is sent anywhere.</p>
      {msg && <p className="text-neutral-400">{msg}</p>}
    </Section>
  )
}
