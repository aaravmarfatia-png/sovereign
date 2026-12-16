// Typed access to the preload bridge (only present on sovereign:// pages).

export type Bridge = {
  invoke<T = unknown>(cmd: string, args?: Record<string, unknown>): Promise<T>
  on(event: string, fn: (payload: unknown) => void): () => void
  pathForFile(file: File): string
  platform: string
}

declare global {
  interface Window {
    sovereign?: Bridge
  }
}

export function bridge(): Bridge {
  if (!window.sovereign) throw new Error("Sovereign bridge unavailable on this page")
  return window.sovereign
}

export type TabInfo = { id: number; title: string; url: string; favicon: string | null; loading: boolean; error: string | null }
export type BrowserState = {
  tabs: TabInfo[]
  activeId: number
  canBack: boolean
  canForward: boolean
  trusted: boolean
  subscription: { id: string; service: string } | null
  focusActive: boolean
  panelOpen: boolean
  panelPillar: string
  toast: string | null
}

export type SearchEngine = "google" | "bing" | "duckduckgo"
export type BrowserSettings = {
  searchEngine: SearchEngine
  dimUntrusted: boolean
  autoIndex: boolean
  vaultDownloads: boolean
  sidebar: boolean
}
