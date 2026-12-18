import { listen } from "@tauri-apps/api/event"
import { useCallback, useEffect, useRef, useState } from "react"

import { errorMessage, isTypingTarget, libraryApi, LIBRARY_EVENT, type LibraryChange, type NoteMeta } from "@/lib/ipc"
import { Hints } from "@/lib/Keys"

const field = "border border-neutral-700 bg-neutral-900 px-2 py-0.5 outline-none focus:border-neutral-400"
const SAVE_DELAY_MS = 400

export function Notes() {
  const [notes, setNotes] = useState<NoteMeta[]>([])
  const [sel, setSel] = useState(0)
  const [open, setOpen] = useState<string | null>(null)
  const [body, setBody] = useState("")
  const [dirty, setDirty] = useState(false)
  const [naming, setNaming] = useState(false)
  const [newName, setNewName] = useState("")
  const [armed, setArmed] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const editor = useRef<HTMLTextAreaElement>(null)
  const saveTimer = useRef<ReturnType<typeof setTimeout> | null>(null)
  const pending = useRef<{ name: string; body: string } | null>(null)

  const reload = useCallback(async () => {
    try {
      setNotes(await libraryApi.notes())
    } catch (e) {
      setError(errorMessage(e))
    }
  }, [])

  const flush = useCallback(async () => {
    if (saveTimer.current) clearTimeout(saveTimer.current)
    saveTimer.current = null
    const p = pending.current
    pending.current = null
    if (!p) return
    try {
      await libraryApi.write(p.name, p.body)
      setDirty(false)
    } catch (e) {
      setError(errorMessage(e))
    }
  }, [])

  const openNote = useCallback(
    async (name: string) => {
      await flush()
      try {
        setBody(await libraryApi.read(name))
        setOpen(name)
        setDirty(false)
        setError(null)
        setTimeout(() => editor.current?.focus(), 0)
      } catch (e) {
        setError(errorMessage(e))
      }
    },
    [flush],
  )

  useEffect(() => {
    void reload()
    // Another device edited a note: refresh the list, and the open note if we have no unsaved edits.
    const un = listen<LibraryChange>(LIBRARY_EVENT, (ev) => {
      if (!ev.payload.notes) return
      void reload()
      if (open && !pending.current) libraryApi.read(open).then(setBody, () => {})
    })
    return () => void un.then((f) => f())
  }, [reload, open])

  useEffect(() => () => void flush(), [flush])

  const onEdit = (v: string) => {
    if (!open) return
    setBody(v)
    setDirty(true)
    pending.current = { name: open, body: v }
    if (saveTimer.current) clearTimeout(saveTimer.current)
    saveTimer.current = setTimeout(() => void flush().then(reload), SAVE_DELAY_MS)
  }

  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (isTypingTarget(e.target) || e.metaKey || e.ctrlKey || e.altKey) return
      const n = notes[sel]
      let handled = true
      switch (e.key) {
        case "j": case "ArrowDown": setSel((i) => Math.min(notes.length - 1, i + 1)); break
        case "k": case "ArrowUp": setSel((i) => Math.max(0, i - 1)); break
        case "Enter": case "o": if (n) void openNote(n.name); break
        case "n": setNaming(true); setNewName(""); break
        case "x":
          if (!n) break
          if (armed) {
            void libraryApi.remove(n.name).then(() => { if (open === n.name) { setOpen(null); setBody("") }; return reload() })
            setArmed(false)
          } else { setArmed(true); e.preventDefault(); return }
          break
        default: handled = false
      }
      if (handled) e.preventDefault()
      setArmed(false)
    }
    window.addEventListener("keydown", onKey)
    return () => window.removeEventListener("keydown", onKey)
  }, [notes, sel, armed, open, openNote, reload])

  const create = async (e: React.FormEvent) => {
    e.preventDefault()
    try {
      const meta = await libraryApi.write(newName, `# ${newName.trim()}\n\n`)
      setNaming(false)
      await reload()
      await openNote(meta.name)
    } catch (err) {
      setError(errorMessage(err))
    }
  }

  return (
    <div className="flex h-full flex-col">
      <nav className="flex min-h-10 flex-wrap items-center gap-x-4 gap-y-1 border-b border-neutral-800 px-3 py-2 text-neutral-500">
        <span className="text-neutral-300">Notes</span>
        <Hints items={[["n", "new"], ["j k", "move"], ["enter", "open"], ["esc", "back to list"], ["x x", "delete"]]} />
        <span className="text-neutral-500">plain .md files in your library</span>
        {error && <span className="ml-auto truncate text-bad">{error}</span>}
      </nav>
      <div className="flex min-h-0 flex-1">
        <ul className="w-56 shrink-0 overflow-auto border-r border-neutral-800 py-1">
          {naming && (
            <li className="px-2">
              <form onSubmit={create}>
                <input autoFocus className={`${field} w-full`} value={newName} onChange={(e) => setNewName(e.target.value)}
                  onKeyDown={(e) => e.key === "Escape" && setNaming(false)} placeholder="note name, enter" />
              </form>
            </li>
          )}
          {notes.map((n, i) => (
            <li key={n.name} onClick={() => { setSel(i); void openNote(n.name) }}
              className={`truncate border-l-2 px-2 ${i === sel ? "border-ok bg-neutral-900" : "border-transparent"} ${open === n.name ? "text-neutral-100" : "text-neutral-400"}`}>
              {n.name}
              {armed && i === sel && <span className="ml-1 text-bad">x again</span>}
            </li>
          ))}
          {notes.length === 0 && !naming && <li className="px-2 text-neutral-500">no notes: press n</li>}
        </ul>
        {open ? (
          <div className="flex min-w-0 flex-1 flex-col">
            <div className="px-3 py-1 text-neutral-500">{open}.md {dirty ? "· saving" : "· saved"}</div>
            <textarea
              ref={editor}
              value={body}
              onChange={(e) => onEdit(e.target.value)}
              onKeyDown={(e) => { if (e.key === "Escape") { void flush(); e.currentTarget.blur() } }}
              onBlur={() => void flush()}
              spellCheck={false}
              className="min-h-0 flex-1 resize-none bg-transparent px-3 py-1 text-neutral-200 outline-none"
            />
          </div>
        ) : (
          <div className="p-3 text-neutral-500">select a note</div>
        )}
      </div>
    </div>
  )
}
