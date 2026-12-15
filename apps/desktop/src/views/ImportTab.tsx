import { listen } from "@tauri-apps/api/event"
import { useEffect, useState } from "react"

import { api, errorMessage, IMPORT_EVENT, type ImportProgress, type ImportSpec } from "@/lib/ipc"

const SE_SITES = ["stackoverflow", "superuser", "serverfault", "askubuntu", "unix", "math", "physics", "cooking", "diy", "english"]
const field = "border border-neutral-700 bg-neutral-900 px-2 py-0.5 outline-none focus:border-neutral-400"

export function ImportTab() {
  const [progress, setProgress] = useState<ImportProgress | null>(null)
  const [err, setErr] = useState<string | null>(null)
  const running = progress !== null && !progress.done

  const [hn, setHn] = useState({ min_points: 300, sinceYear: "", max_items: 1000, with_comments: true })
  const [se, setSe] = useState({ site: "stackoverflow", tagged: "", min_score: 25, max_items: 1000, api_key: "" })

  useEffect(() => {
    const un = listen<ImportProgress>(IMPORT_EVENT, (e) => setProgress(e.payload))
    return () => void un.then((f) => f())
  }, [])

  const start = async (spec: ImportSpec) => {
    setErr(null)
    setProgress({ source: spec.source, fetched: 0, inserted: 0, updated: 0, unchanged: 0, skipped: 0, done: false, cancelled: false, error: null, note: null })
    try {
      await api.importStart(spec)
    } catch (e) {
      setErr(errorMessage(e))
      setProgress(null)
    }
  }

  const sinceUnix = hn.sinceYear ? Date.UTC(Number(hn.sinceYear), 0, 1) / 1000 : null

  return (
    <div className="space-y-4 p-3">
      <form
        className="space-y-1"
        onSubmit={(e) => {
          e.preventDefault()
          void start({ source: "hacker_news", min_points: hn.min_points, since: sinceUnix, max_items: hn.max_items, with_comments: hn.with_comments })
        }}
      >
        <div className="text-neutral-300">Hacker News <span className="text-neutral-500">(Algolia API · stories + top 40 comments · ~2.5 req/s)</span></div>
        <div className="flex flex-wrap items-center gap-3">
          <label>min points <input type="number" min={0} className={`${field} w-20`} value={hn.min_points} onChange={(e) => setHn({ ...hn, min_points: Number(e.target.value) })} /></label>
          <label>since year <input inputMode="numeric" placeholder="any" className={`${field} w-16`} value={hn.sinceYear} onChange={(e) => setHn({ ...hn, sinceYear: e.target.value.replace(/\D/g, "").slice(0, 4) })} /></label>
          <label>max <input type="number" min={1} className={`${field} w-24`} value={hn.max_items} onChange={(e) => setHn({ ...hn, max_items: Number(e.target.value) })} /></label>
          <label><input type="checkbox" checked={hn.with_comments} onChange={(e) => setHn({ ...hn, with_comments: e.target.checked })} /> comments</label>
          <button disabled={running} className="border border-neutral-600 px-2 disabled:opacity-40">import</button>
        </div>
      </form>

      <form
        className="space-y-1"
        onSubmit={(e) => {
          e.preventDefault()
          void start({ source: "stack_exchange", site: se.site, tagged: se.tagged || null, min_score: se.min_score, max_items: se.max_items, api_key: se.api_key || null })
        }}
      >
        <div className="text-neutral-300">Stack Exchange <span className="text-neutral-500">(API v2.3 · top-voted questions + top 3 answers · 300 req/day without key)</span></div>
        <div className="flex flex-wrap items-center gap-3">
          <label>site <input list="se-sites" className={`${field} w-32`} value={se.site} onChange={(e) => setSe({ ...se, site: e.target.value.trim() })} /></label>
          <datalist id="se-sites">{SE_SITES.map((s) => <option key={s} value={s} />)}</datalist>
          <label>tags <input placeholder="rust;async" className={`${field} w-32`} value={se.tagged} onChange={(e) => setSe({ ...se, tagged: e.target.value })} /></label>
          <label>min score <input type="number" className={`${field} w-20`} value={se.min_score} onChange={(e) => setSe({ ...se, min_score: Number(e.target.value) })} /></label>
          <label>max <input type="number" min={1} className={`${field} w-24`} value={se.max_items} onChange={(e) => setSe({ ...se, max_items: Number(e.target.value) })} /></label>
          <label>key <input placeholder="optional" className={`${field} w-28`} value={se.api_key} onChange={(e) => setSe({ ...se, api_key: e.target.value.trim() })} /></label>
          <button disabled={running} className="border border-neutral-600 px-2 disabled:opacity-40">import</button>
        </div>
      </form>

      {err && <div className="text-red-400">{err}</div>}
      {progress && (
        <div className="border-t border-neutral-800 pt-2">
          <span className="text-neutral-300">{progress.source}</span>{" "}
          {progress.fetched} fetched · {progress.inserted} new · {progress.updated} updated · {progress.unchanged} unchanged · {progress.skipped} skipped
          {running && <button onClick={() => void api.importCancel()} className="ml-3 border border-neutral-600 px-2">cancel</button>}
          {progress.done && <span className="ml-2 text-neutral-500">{progress.cancelled ? "cancelled" : "done"}</span>}
          {progress.error && <div className="text-red-400">{progress.error}</div>}
          {progress.note && <div className="text-neutral-500">{progress.note}</div>}
        </div>
      )}
    </div>
  )
}
