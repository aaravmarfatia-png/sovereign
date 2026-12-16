// Browser-only settings (search engine, Truth Lens behaviour, downloads to Vault).

import { useEffect, useState } from "react"

import { bridge, type BrowserSettings, type SearchEngine } from "./bridge"

const ENGINES: Array<[SearchEngine, string]> = [
  ["google", "Google (Truth Lens panel)"],
  ["bing", "Bing (Truth Lens panel)"],
  ["duckduckgo", "DuckDuckGo"],
]

export function BrowserSettingsView() {
  const b = bridge()
  const [s, setS] = useState<BrowserSettings | null>(null)
  useEffect(() => {
    void b.invoke<BrowserSettings>("settings_get").then(setS)
  }, [])
  if (!s) return null
  const set = async (patch: Partial<BrowserSettings>) => setS(await b.invoke<BrowserSettings>("settings_set", { settings: { ...s, ...patch } }))

  const check = (key: "dimUntrusted" | "autoIndex" | "vaultDownloads" | "sidebar", label: string, hint: string) => (
    <label className="mt-2 flex items-start gap-2">
      <input type="checkbox" checked={s[key]} onChange={(e) => void set({ [key]: e.target.checked })} className="mt-0.5" />
      <span>
        {label}
        <span className="block text-xs text-neutral-600">{hint}</span>
      </span>
    </label>
  )

  return (
    <section className="border-b border-neutral-800 p-3">
      <h2 className="text-neutral-100">browser</h2>
      <label className="mt-2 flex items-center gap-2">
        search with
        <select value={s.searchEngine} onChange={(e) => void set({ searchEngine: e.target.value as SearchEngine })} className="bg-neutral-900 px-1">
          {ENGINES.map(([id, label]) => (
            <option key={id} value={id}>
              {label}
            </option>
          ))}
        </select>
      </label>
      {check("dimUntrusted", "Fade untrusted results", "On Google and Bing, results from sites outside your trusted index are dimmed.")}
      {check("autoIndex", "Auto-index trusted pages", "Pages you stay on for 4 s on trusted sites join your local index. Never pages with a password field.")}
      {check("vaultDownloads", "File downloads in the Life Vault", "Downloaded PDFs and images are copied into the Vault and named by date and amount.")}
      {check("sidebar", "Open the sidebar at startup", "")}
    </section>
  )
}
