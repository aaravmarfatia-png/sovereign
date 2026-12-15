// Process contract with the Rust worker (src-tauri/src/subkill.rs).
// stdin: exactly one Job as JSON. stdout: NDJSON RunnerEvents. Nothing else
// may be written to stdout; diagnostics go to stderr. Credentials arrive only
// on stdin (never argv/env, which other processes can read).

export type Job = {
  job_id: number
  login_url: string
  billing_url: string | null
  /** Site script id (registry.ts); null/"generic" = detect from the login host. */
  script_id: string | null
  username: string
  password: string
  /** Visible browser so the user can solve CAPTCHA/2FA by hand. */
  headed: boolean
  /** Navigate and locate the cancel control, but click nothing that cancels. */
  dry_run: boolean
  /** Per-subscription browser profile (cookies persist between runs). */
  profile_dir: string
  evidence_path: string
  timeout_ms: number
}

export type RunnerEvent =
  | { event: "step"; step: string; detail?: string }
  | { event: "needs_user"; reason: string }
  | { event: "evidence"; path: string }
  | { event: "done"; status: "cancelled" | "dry_run_ok"; detail?: string }
  | { event: "failed"; error: string }

export function emit(e: RunnerEvent) {
  process.stdout.write(JSON.stringify(e) + "\n")
}

export function parseJob(raw: string): Job {
  const j = JSON.parse(raw) as Partial<Job>
  const str = (k: keyof Job) => {
    if (typeof j[k] !== "string" || !(j[k] as string)) throw new Error(`job.${k} missing`)
    return j[k] as string
  }
  const url = (k: "login_url" | "billing_url") => {
    const v = j[k]
    if (v == null) return null
    const u = new URL(v)
    if (u.protocol !== "https:" && !(u.protocol === "http:" && ["127.0.0.1", "localhost"].includes(u.hostname)))
      throw new Error(`job.${k} must be https`)
    return u.href
  }
  const scriptId = j.script_id == null ? null : String(j.script_id)
  if (scriptId !== null && !/^[a-z0-9_-]{1,32}$/.test(scriptId)) throw new Error("job.script_id invalid")
  const login = url("login_url")
  if (!login) throw new Error("job.login_url missing")
  return {
    job_id: Number(j.job_id),
    login_url: login,
    billing_url: url("billing_url"),
    script_id: scriptId,
    username: str("username"),
    password: str("password"),
    headed: Boolean(j.headed),
    dry_run: Boolean(j.dry_run),
    profile_dir: str("profile_dir"),
    evidence_path: str("evidence_path"),
    timeout_ms: Math.min(Math.max(Number(j.timeout_ms) || 180_000, 10_000), 15 * 60_000),
  }
}
