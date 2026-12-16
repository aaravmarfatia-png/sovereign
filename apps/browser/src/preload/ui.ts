// Preload for our own UI pages. It is attached to web tabs too (a tab can show
// the new tab page or the Focus Shield page), so it exposes the bridge ONLY on
// sovereign:// pages. The main process re-checks the sender on every call.

import { contextBridge, ipcRenderer, webUtils } from "electron"

if (location.protocol === "sovereign:") {
  const listeners = new Map<string, Set<(payload: unknown) => void>>()
  ipcRenderer.on("sov:event", (_e, event: string, payload: unknown) => {
    for (const fn of listeners.get(event) ?? []) fn(payload)
  })

  contextBridge.exposeInMainWorld("sovereign", {
    invoke: async (cmd: string, args?: Record<string, unknown>) => {
      try {
        return await ipcRenderer.invoke("sov:invoke", cmd, args ?? {})
      } catch (e) {
        // Main serializes core errors as JSON inside the Error message; unwrap to {kind, message}.
        const msg = String((e as Error)?.message ?? e)
        const i = msg.indexOf("{")
        let parsed: unknown = null
        if (i >= 0) {
          try {
            parsed = JSON.parse(msg.slice(i))
          } catch {
            parsed = null
          }
        }
        if (parsed && typeof parsed === "object" && typeof (parsed as { message?: unknown }).message === "string") throw parsed
        throw { kind: "error", message: msg.replace(/^Error invoking remote method 'sov:invoke': (Error: )?/, "") }
      }
    },
    on: (event: string, fn: (payload: unknown) => void) => {
      let set = listeners.get(event)
      if (!set) listeners.set(event, (set = new Set()))
      set.add(fn)
      return () => set.delete(fn)
    },
    pathForFile: (file: File) => webUtils.getPathForFile(file),
    platform: process.platform,
  })
}
