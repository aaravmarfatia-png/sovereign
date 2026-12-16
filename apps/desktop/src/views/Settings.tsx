import { open } from "@tauri-apps/plugin-dialog"
import { useEffect, useState, type ReactNode } from "react"

import { errorMessage, libraryApi, type LibraryInfo } from "@/lib/ipc"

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
      <nav className="flex gap-4 border-b border-neutral-800 px-3 py-1.5 text-neutral-500">
        <span className="text-neutral-300">Settings</span>
        {error && <span className="ml-auto truncate text-red-400">{error}</span>}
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
        <p className="mt-1 text-neutral-600">If the folder already has a Sovereign library (from another computer), it is loaded; otherwise this computer's data is written there.</p>
      </Section>
      {extra}
    </div>
  )
}
