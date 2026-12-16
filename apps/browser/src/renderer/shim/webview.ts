// Stands in for @tauri-apps/api/webview: the Vault view's native drag-drop
// event, rebuilt from DOM drag events plus the preload's file-path lookup.
import { bridge } from "../bridge"

type DragDrop = { type: "enter" | "over"; paths: string[] } | { type: "leave" } | { type: "drop"; paths: string[] }

export function getCurrentWebview() {
  return {
    async onDragDropEvent(handler: (ev: { payload: DragDrop }) => void): Promise<() => void> {
      let depth = 0
      const hasFiles = (e: DragEvent) => Array.from(e.dataTransfer?.types ?? []).includes("Files")
      const enter = (e: DragEvent) => {
        if (!hasFiles(e)) return
        e.preventDefault()
        if (depth++ === 0) handler({ payload: { type: "enter", paths: [] } })
      }
      const over = (e: DragEvent) => {
        if (!hasFiles(e)) return
        e.preventDefault()
        if (e.dataTransfer) e.dataTransfer.dropEffect = "copy"
      }
      const leave = (e: DragEvent) => {
        if (!hasFiles(e)) return
        if (--depth <= 0) {
          depth = 0
          handler({ payload: { type: "leave" } })
        }
      }
      const drop = (e: DragEvent) => {
        if (!hasFiles(e)) return
        e.preventDefault()
        depth = 0
        const paths = Array.from(e.dataTransfer?.files ?? []).map((f) => bridge().pathForFile(f)).filter(Boolean)
        handler({ payload: { type: "drop", paths } })
      }
      window.addEventListener("dragenter", enter)
      window.addEventListener("dragover", over)
      window.addEventListener("dragleave", leave)
      window.addEventListener("drop", drop)
      return () => {
        window.removeEventListener("dragenter", enter)
        window.removeEventListener("dragover", over)
        window.removeEventListener("dragleave", leave)
        window.removeEventListener("drop", drop)
      }
    },
  }
}
