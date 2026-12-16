// Tiny plain-JSON settings file (local-first: human-readable, no database).

import { mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs"
import path from "node:path"

export class JsonFile<T extends object> {
  private value: T
  private readonly file: string
  private readonly defaults: T

  constructor(dir: string, name: string, defaults: T) {
    this.defaults = defaults
    this.file = path.join(dir, name)
    try {
      this.value = { ...defaults, ...(JSON.parse(readFileSync(this.file, "utf8")) as Partial<T>) }
    } catch {
      this.value = { ...defaults }
    }
  }

  get(): T {
    return this.value
  }

  set(next: T) {
    this.value = { ...this.defaults, ...next }
    mkdirSync(path.dirname(this.file), { recursive: true })
    const tmp = `${this.file}.tmp`
    writeFileSync(tmp, `${JSON.stringify(this.value, null, 2)}\n`)
    renameSync(tmp, this.file) // atomic: a crash never leaves half a file
  }
}

export type SearchEngine = "google" | "bing" | "duckduckgo"

export type BrowserSettings = {
  searchEngine: SearchEngine
  /** Fade results from untrusted domains on Google/Bing. */
  dimUntrusted: boolean
  /** Add pages you read on trusted domains to the local Truth Lens index. */
  autoIndex: boolean
  /** File downloaded PDFs and images into the Life Vault. */
  vaultDownloads: boolean
  /** Sidebar open at startup. */
  sidebar: boolean
}

export const DEFAULT_SETTINGS: BrowserSettings = {
  searchEngine: "google",
  dimUntrusted: true,
  autoIndex: false, // opt-in, as in the extension
  vaultDownloads: true,
  sidebar: false,
}

export const SEARCH_URL: Record<SearchEngine, string> = {
  google: "https://www.google.com/search?q=",
  bing: "https://www.bing.com/search?q=",
  duckduckgo: "https://duckduckgo.com/?q=",
}

export function sanitizeSettings(raw: Partial<BrowserSettings>): BrowserSettings {
  const s = { ...DEFAULT_SETTINGS, ...raw }
  return {
    searchEngine: s.searchEngine in SEARCH_URL ? s.searchEngine : "google",
    dimUntrusted: s.dimUntrusted === true,
    autoIndex: s.autoIndex === true,
    vaultDownloads: s.vaultDownloads === true,
    sidebar: s.sidebar === true,
  }
}
