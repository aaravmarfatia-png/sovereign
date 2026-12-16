// Focus Shield (F-04) built into the browser. Same rules as the extension
// (apps/extension/lib/focus.ts is the single source of the logic and its
// tests), enforced at the network layer of the browser's own session, so it
// can't be switched off by removing an extension.

import { randomFillSync } from "node:crypto"

import {
  DEFAULT_FOCUS,
  hostBlocked,
  isActive,
  makeChallenge,
  sanitize,
  weakens,
  type FocusConfig,
} from "../../../extension/lib/focus"
import { JsonFile } from "./store"

export type FocusState = { config: FocusConfig; active: boolean; bypassUntil: number | null }
export type FocusResult = { ok: true; state: FocusState; challenge?: string } | { ok: false; error: string; state: FocusState }

type Saved = { config: FocusConfig; bypassUntil: number | null }

export const BLOCKED_PAGE = "sovereign://app/blocked.html"

export class FocusShield {
  private file: JsonFile<Saved>
  private challenge: string | null = null
  private lastActive = false
  private timer: NodeJS.Timeout | null = null

  /** `onChange` runs when the shield goes up or down (the browser redirects open tabs). */
  constructor(dir: string, private readonly onChange: (state: FocusState, cameUp: boolean) => void) {
    this.file = new JsonFile<Saved>(dir, "focus.json", { config: DEFAULT_FOCUS, bypassUntil: null })
  }

  private get saved(): Saved {
    const s = this.file.get()
    return { config: sanitize(s.config), bypassUntil: typeof s.bypassUntil === "number" && s.bypassUntil > Date.now() ? s.bypassUntil : null }
  }

  state(now = new Date()): FocusState {
    const { config, bypassUntil } = this.saved
    return { config, bypassUntil, active: isActive(config, now, bypassUntil) }
  }

  /** Should a request to `url` be stopped right now? */
  blocks(url: string): boolean {
    let host: string
    try {
      const u = new URL(url)
      if (u.protocol !== "http:" && u.protocol !== "https:" && u.protocol !== "ws:" && u.protocol !== "wss:") return false
      host = u.hostname
    } catch {
      return false
    }
    const s = this.state()
    return s.active && hostBlocked(host, s.config.sites)
  }

  start() {
    this.lastActive = this.state().active
    this.timer = setInterval(() => this.tick(), 15_000)
  }

  stop() {
    if (this.timer) clearInterval(this.timer)
  }

  private tick() {
    const s = this.state()
    if (s.active !== this.lastActive) {
      this.lastActive = s.active
      this.onChange(s, s.active)
    }
  }

  newChallenge(): FocusResult {
    // Kept in main-process memory only; never handed to web content.
    this.challenge = makeChallenge(this.saved.config.challengeLength, (a) => randomFillSync(a))
    return { ok: true, state: this.state(), challenge: this.challenge }
  }

  solve(typed: string): FocusResult {
    const challenge = this.challenge
    this.challenge = null // one attempt per string
    if (!challenge || typed !== challenge) return { ok: false, error: "that doesn't match; here is a new string", state: this.state() }
    const { config } = this.saved
    this.file.set({ config, bypassUntil: Date.now() + config.unlockMinutes * 60_000 })
    this.tick()
    return { ok: true, state: this.state() }
  }

  save(next: FocusConfig): FocusResult {
    const prev = this.saved
    const clean = sanitize(next)
    const s = this.state()
    if (s.active && weakens(prev.config, clean)) {
      return { ok: false, error: "the shield is up: solve the challenge before loosening it", state: s }
    }
    this.file.set({ config: clean, bypassUntil: prev.bypassUntil })
    this.tick()
    return { ok: true, state: this.state() }
  }
}
