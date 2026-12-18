import { listen } from "@tauri-apps/api/event"
import { getCurrentWebview } from "@tauri-apps/api/webview"
import { useCallback, useEffect, useRef, useState } from "react"

import {
  DOC_TYPES,
  errorMessage,
  fileName,
  isTypingTarget,
  LIBRARY_EVENT,
  money,
  parseMoney,
  vaultApi,
  VAULT_EVENT,
  type DocType,
  type VaultDocument,
  type VaultStatus,
} from "@/lib/ipc"
import { Hints } from "@/lib/Keys"

const field = "border border-neutral-700 bg-neutral-900 px-2 py-0.5 outline-none focus:border-neutral-400"
const statusColor: Record<VaultDocument["status"], string> = {
  pending: "text-neutral-500",
  processing: "text-warn",
  filed: "text-ok",
  needs_review: "text-warn",
  failed: "text-bad",
}
const label = (t: DocType) => t.replace(/_/g, " ")

export function Vault() {
  const [docs, setDocs] = useState<VaultDocument[]>([])
  const [status, setStatus] = useState<VaultStatus | null>(null)
  const [q, setQ] = useState("")
  const [sel, setSel] = useState(0)
  const [editing, setEditing] = useState<VaultDocument | null>(null)
  const [text, setText] = useState<string | null>(null)
  const [armed, setArmed] = useState(false)
  const [over, setOver] = useState(false)
  const [note, setNote] = useState("")
  const [error, setError] = useState<string | null>(null)
  const search = useRef<HTMLInputElement>(null)
  const body = useRef<HTMLTableSectionElement>(null)

  const reload = useCallback(async () => {
    try {
      const [d, s] = await Promise.all([vaultApi.list(q.trim()), vaultApi.status()])
      setDocs(d)
      setStatus(s)
      setError(null)
    } catch (e) {
      setError(errorMessage(e))
    }
  }, [q])

  useEffect(() => {
    const t = setTimeout(() => void reload(), 60)
    return () => clearTimeout(t)
  }, [reload])

  useEffect(() => {
    const subs = [
      listen<VaultDocument>(VAULT_EVENT, () => void reload()),
      listen(LIBRARY_EVENT, () => void reload()),
      // Native drag-drop gives real file paths (HTML5 drop does not).
      getCurrentWebview().onDragDropEvent((ev) => {
        const p = ev.payload
        if (p.type === "enter" || p.type === "over") setOver(true)
        else if (p.type === "leave") setOver(false)
        else if (p.type === "drop") {
          setOver(false)
          vaultApi.ingest(p.paths).then(
            (n) => setNote(`${n} ${n === 1 ? "file" : "files"} queued, originals left where they were`),
            (e) => setError(errorMessage(e)),
          )
        }
      }),
    ]
    return () => subs.forEach((s) => void s.then((f) => f()))
  }, [reload])

  useEffect(() => {
    body.current?.children[sel]?.scrollIntoView({ block: "nearest" })
  }, [sel])

  useEffect(() => {
    if (editing) return
    const onKey = (e: KeyboardEvent) => {
      if (isTypingTarget(e.target) || e.metaKey || e.ctrlKey || e.altKey) return
      const d = docs[sel]
      let handled = true
      switch (e.key) {
        case "/": search.current?.select(); break
        case "j": case "ArrowDown": setSel((i) => Math.min(docs.length - 1, i + 1)); setText(null); break
        case "k": case "ArrowUp": setSel((i) => Math.max(0, i - 1)); setText(null); break
        case "e": case "Enter": if (d) setEditing(d); break
        case "r": if (d) vaultApi.reveal(d.id).catch((err) => setError(errorMessage(err))); break
        case "t": if (d) { if (text !== null) setText(null); else vaultApi.text(d.id).then(setText, (err) => setError(errorMessage(err))) } break
        case "R": void vaultApi.rescan().then((n) => setNote(`rescan: ${n} ${n === 1 ? "file" : "files"} queued`)); break
        case "x":
          if (!d) break
          if (armed) { void vaultApi.forget(d.id).then(reload); setArmed(false) } else { setArmed(true); e.preventDefault(); return }
          break
        default: handled = false
      }
      if (handled) e.preventDefault()
      setArmed(false)
    }
    window.addEventListener("keydown", onKey)
    return () => window.removeEventListener("keydown", onKey)
  }, [docs, sel, armed, editing, text, reload])

  const review = status?.counts.find(([s]) => s === "needs_review")?.[1] ?? 0
  const cur = docs[sel]

  return (
    <div className={`flex h-full flex-col ${over ? "outline outline-2 -outline-offset-4 outline-ok" : ""}`}>
      <nav className="flex min-h-10 flex-wrap items-center gap-x-4 gap-y-1 border-b border-neutral-800 px-3 py-2 text-neutral-500">
        <span className="text-neutral-300">Life Vault</span>
        <Hints items={[["/", "search"], ["e", "fix fields"], ["t", "text"], ["r", "reveal"], ["R", "rescan"], ["x x", "forget"]]} />
        <span className="text-neutral-500">or drop files anywhere</span>
        {error && <span className="ml-auto truncate text-bad">{error}</span>}
      </nav>
      {status && !status.tesseract && (
        <p className="border-b border-neutral-800 px-3 py-1 text-warn">
          Tesseract OCR not found, so images will wait in Review. Install it (macOS: brew install tesseract) and press R. PDFs with a text layer work without it.
        </p>
      )}
      {editing && <EditForm doc={editing} onClose={(saved) => { setEditing(null); if (saved) void reload() }} onError={setError} />}
      <div className="flex items-center gap-2 px-3 pt-2">
        <input ref={search} value={q} onChange={(e) => setQ(e.target.value)} onKeyDown={(e) => e.key === "Escape" && e.currentTarget.blur()}
          placeholder="search document text" className={`${field} w-full`} />
        <span className="shrink-0 text-neutral-500">{docs.length} docs{review > 0 && <span className="text-warn"> · {review} to review</span>}</span>
      </div>
      <div className="min-h-0 flex-1 overflow-auto p-3">
        <table className="w-full table-fixed border-collapse tabular-nums [&_td]:px-2 [&_th]:px-2">
          <colgroup><col className="w-[13ch]" /><col className="w-[16ch]" /><col className="w-[14ch]" /><col /><col className="w-[18ch]" /></colgroup>
          <thead className="text-left text-neutral-500">
            <tr>
              <th className="font-normal">date</th><th className="font-normal">type</th>
              <th className="text-right font-normal">amount</th><th className="font-normal">filed as</th><th className="font-normal">status</th>
            </tr>
          </thead>
          <tbody ref={body}>
            {docs.map((d, i) => (
              <tr key={d.id} onClick={() => { setSel(i); setText(null) }} onDoubleClick={() => setEditing(d)} className={i === sel ? "bg-neutral-900" : ""}>
                <td className={`border-l-2 ${i === sel ? "border-ok" : "border-transparent"}`}>{d.doc_date ?? "—"}</td>
                <td>{label(d.doc_type)}</td>
                <td className="text-right">{d.amount_minor !== null ? money(d.amount_minor, d.currency ?? "USD") : ""}</td>
                <td className="truncate text-neutral-100" title={d.stored_path}>{fileName(d.stored_path)}</td>
                <td className={`truncate ${statusColor[d.status]}`}>
                  {d.status.replace("_", " ")}
                  {armed && i === sel && <span className="ml-1 text-bad">x again (file stays on disk)</span>}
                </td>
              </tr>
            ))}
            {docs.length === 0 && (
              <tr><td colSpan={5} className="py-6 whitespace-normal text-neutral-500">
                {q ? "no matches" : "Drop bills, receipts and statements onto this window, or save them into Vault/Inbox in your library. They are read on this computer and renamed like 2026-04-15_Medical_Bill_USD150.00.pdf."}
              </td></tr>
            )}
          </tbody>
        </table>
        {cur?.error && <p className="mt-2 px-2 text-warn">{cur.original_name}: {cur.error}</p>}
        {text !== null && <pre className="mt-2 whitespace-pre-wrap border-t border-neutral-800 px-2 pt-2 text-neutral-400">{text || "(no text)"}</pre>}
      </div>
      <footer className="truncate border-t border-neutral-800 px-3 py-1 text-neutral-500">
        {note || (status ? `vault: ${status.dir}${status.tesseract ? ` · OCR: ${status.tesseract}` : ""}` : "")}
      </footer>
    </div>
  )
}

function EditForm({ doc, onClose, onError }: { doc: VaultDocument; onClose: (saved: boolean) => void; onError: (e: string) => void }) {
  const [f, setF] = useState({
    doc_type: doc.doc_type,
    doc_date: doc.doc_date ?? "",
    amount: doc.amount_minor !== null ? (doc.amount_minor / 100).toFixed(2) : "",
    currency: doc.currency ?? "USD",
  })
  const save = async (e: React.FormEvent) => {
    e.preventDefault()
    const amount_minor = parseMoney(f.amount)
    if (amount_minor === undefined) return onError("amount must look like 12.99")
    try {
      await vaultApi.update(doc.id, { doc_type: f.doc_type, doc_date: f.doc_date || null, amount_minor, currency: f.currency })
      onClose(true)
    } catch (err) {
      onError(errorMessage(err))
    }
  }
  return (
    <form onSubmit={save} onKeyDown={(e) => e.key === "Escape" && onClose(false)} className="flex flex-wrap items-center gap-2 border-b border-neutral-800 px-3 py-2">
      <span className="text-neutral-400">{doc.original_name}</span>
      <select autoFocus className={field} value={f.doc_type} onChange={(e) => setF({ ...f, doc_type: e.target.value as DocType })}>
        {DOC_TYPES.map((t) => <option key={t} value={t}>{label(t)}</option>)}
      </select>
      <input type="date" className={field} value={f.doc_date} onChange={(e) => setF({ ...f, doc_date: e.target.value })} />
      <input className={`${field} w-24`} placeholder="amount" value={f.amount} onChange={(e) => setF({ ...f, amount: e.target.value })} />
      <input className={`${field} w-14`} maxLength={3} value={f.currency} onChange={(e) => setF({ ...f, currency: e.target.value })} />
      <button className="border border-neutral-700 px-2">file it</button>
      <span className="flex gap-3 text-neutral-500"><Hints items={[["enter", "save and rename"], ["esc", "cancel"]]} /> a date is required to file</span>
    </form>
  )
}
