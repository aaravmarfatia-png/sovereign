// Client for the Rust core sidecar (apps/desktop/src-tauri/src/bin/sovereign-core.rs).
// Newline-delimited JSON over stdio; see that file for the protocol.

import { spawn, type ChildProcessWithoutNullStreams } from "node:child_process"
import { existsSync, readdirSync } from "node:fs"
import path from "node:path"
import { createInterface } from "node:readline"

export type CoreError = { kind: string; message: string }
type Pending = { resolve: (v: unknown) => void; reject: (e: CoreError) => void; timer: NodeJS.Timeout }
type Listener = (event: string, payload: unknown) => void

const TIMEOUT_MS = 60_000

/** Finds the core binary and the SubKill runner for dev checkouts and packaged builds. */
export function locateBinaries(appRoot: string, resourcesPath: string, packaged: boolean) {
  const exe = process.platform === "win32" ? ".exe" : ""
  if (packaged) {
    const bin = path.join(resourcesPath, "bin")
    const runner = path.join(bin, `subkill-runner${exe}`)
    const script = path.join(resourcesPath, "subkill-runner-app", "runner.mjs")
    return { core: path.join(bin, `sovereign-core${exe}`), runner: existsSync(runner) ? runner : undefined, runnerScript: existsSync(script) ? script : undefined }
  }
  const repo = path.resolve(appRoot, "../..")
  const core = [path.join(repo, "target/debug", `sovereign-core${exe}`), path.join(repo, "target/release", `sovereign-core${exe}`)].find(existsSync)
  // `pnpm --filter @sovereign/subkill-runner build:sidecar` puts it here (named with the target triple).
  const sidecars = path.join(repo, "apps/desktop/src-tauri/binaries")
  let runner: string | undefined
  try {
    const f = readdirSync(sidecars).find((n) => n.startsWith("subkill-runner-"))
    if (f) runner = path.join(sidecars, f)
  } catch {
    // not built; SubKill reports a clear error when a cancellation runs
  }
  return { core: core ?? path.join(repo, "target/debug", `sovereign-core${exe}`), runner, runnerScript: undefined }
}

export class Core {
  private child: ChildProcessWithoutNullStreams | null = null
  private nextId = 1
  private pending = new Map<number, Pending>()
  private listeners = new Set<Listener>()
  private ready: Promise<void> | null = null
  private stopping = false
  /** Set when the core refused to boot (e.g. the desktop app holds the data folder). */
  fatal: string | null = null

  constructor(private readonly bin: { core: string; runner?: string; runnerScript?: string }) {}

  on(fn: Listener): () => void {
    this.listeners.add(fn)
    return () => this.listeners.delete(fn)
  }

  start(): Promise<void> {
    if (this.ready) return this.ready
    this.ready = new Promise((resolve, reject) => {
      if (!existsSync(this.bin.core)) {
        reject(new Error(`Sovereign core not found at ${this.bin.core}. Run \`pnpm --filter @sovereign/browser core:build\`.`))
        return
      }
      const env: NodeJS.ProcessEnv = { ...process.env }
      if (this.bin.runner) env.SOVEREIGN_SUBKILL_RUNNER = this.bin.runner
      if (this.bin.runnerScript) env.SOVEREIGN_SUBKILL_SCRIPT = this.bin.runnerScript
      const child = spawn(this.bin.core, [], { env, stdio: ["pipe", "pipe", "pipe"], windowsHide: true })
      this.child = child
      child.stderr.on("data", (d: Buffer) => process.stderr.write(`[core] ${d}`))
      child.on("error", (e) => reject(e))
      let booted = false
      child.on("exit", (code) => {
        this.child = null
        this.ready = null
        if (!booted) reject(new Error(this.fatal ?? `Sovereign core exited during startup (${code ?? "signal"})`))
        for (const [, p] of this.pending) {
          clearTimeout(p.timer)
          p.reject({ kind: "sidecar", message: `Sovereign core exited (${code ?? "signal"})` })
        }
        this.pending.clear()
        if (!this.stopping && booted && !this.fatal) {
          console.error(`[core] exited with ${code}; restarting in 1s`)
          setTimeout(() => void this.start().catch((e) => console.error("[core] restart failed", e)), 1000)
        }
      })
      createInterface({ input: child.stdout }).on("line", (line) => {
        let msg: { id?: number; ok?: boolean; result?: unknown; error?: CoreError; event?: string; payload?: unknown }
        try {
          msg = JSON.parse(line)
        } catch {
          console.error("[core] non-protocol line", line.slice(0, 200))
          return
        }
        if (typeof msg.event === "string") {
          if (msg.event === "core-ready") {
            booted = true
            resolve()
          }
          if (msg.event === "core-error") this.fatal = String((msg.payload as { message?: unknown } | undefined)?.message ?? "core failed to start")
          for (const l of this.listeners) l(msg.event, msg.payload)
          return
        }
        const p = typeof msg.id === "number" ? this.pending.get(msg.id) : undefined
        if (!p || typeof msg.id !== "number") return
        this.pending.delete(msg.id)
        clearTimeout(p.timer)
        if (msg.ok) p.resolve(msg.result)
        else p.reject(msg.error ?? { kind: "sidecar", message: "unknown error" })
      })
    })
    return this.ready
  }

  async call<T = unknown>(method: string, args: Record<string, unknown> = {}): Promise<T> {
    if (this.fatal) throw { kind: "sidecar", message: this.fatal } satisfies CoreError
    try {
      await this.start()
    } catch (e) {
      throw { kind: "sidecar", message: (e as Error).message } satisfies CoreError
    }
    const child = this.child
    if (!child) throw { kind: "sidecar", message: "Sovereign core is not running" } satisfies CoreError
    const id = this.nextId++
    return new Promise<T>((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(id)
        reject({ kind: "sidecar", message: `${method} timed out` })
      }, TIMEOUT_MS)
      this.pending.set(id, { resolve: resolve as (v: unknown) => void, reject, timer })
      child.stdin.write(`${JSON.stringify({ id, method, args })}\n`)
    })
  }

  stop() {
    this.stopping = true
    this.child?.stdin.end() // EOF: the core does a final library export and exits
  }
}
