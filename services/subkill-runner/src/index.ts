// SubKill runner entry point. One job per process.
import { mkdirSync } from "node:fs"
import path from "node:path"

import { chromium, type BrowserContext } from "playwright-core"

import { NeedsUser, run } from "./flow"
import { emit, parseJob, type Job } from "./protocol"

async function readStdin(): Promise<string> {
  const chunks: Buffer[] = []
  for await (const c of process.stdin) chunks.push(c as Buffer)
  return Buffer.concat(chunks).toString("utf8")
}

let ctx: BrowserContext | null = null
async function shutdown(code: number): Promise<never> {
  await ctx?.close().catch(() => {})
  process.exit(code)
}
process.on("SIGTERM", () => void shutdown(143))
process.on("SIGINT", () => void shutdown(130))

async function main() {
  let job: Job
  try {
    job = parseJob(await readStdin())
  } catch (e) {
    emit({ event: "failed", error: `bad job: ${(e as Error).message}` })
    return shutdown(2)
  }
  const timer = setTimeout(() => {
    emit({ event: "failed", error: `timed out after ${Math.round(job.timeout_ms / 1000)}s` })
    void shutdown(1)
  }, job.timeout_ms)

  try {
    mkdirSync(job.profile_dir, { recursive: true })
    mkdirSync(path.dirname(job.evidence_path), { recursive: true })
    emit({ event: "step", step: "launch", detail: job.headed ? "visible" : "headless" })
    // Dedicated profile per subscription; never the user's own Chrome profile.
    // No tracing/video: they would record typed credentials.
    ctx = await chromium.launchPersistentContext(job.profile_dir, {
      channel: "chrome",
      headless: !job.headed,
      viewport: { width: 1280, height: 900 },
      acceptDownloads: false,
    })
    await run(ctx, job)
    clearTimeout(timer)
    return shutdown(0)
  } catch (e) {
    clearTimeout(timer)
    if (e instanceof NeedsUser) {
      emit({ event: "needs_user", reason: e.message })
      return shutdown(0)
    }
    emit({ event: "failed", error: (e as Error).message.split("\n")[0] ?? String(e) })
    return shutdown(1)
  }
}

void main()
