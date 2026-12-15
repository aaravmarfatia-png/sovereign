// Generic "log in → find billing → walk the cancel flow" automation.
// Guard rails: allowlist + hard denylist for clicks, a click budget, and
// success only on confirmation text. Anything unclear ends as needs_user.

import type { BrowserContext, Page } from "playwright-core"

import { emit, type Job } from "./protocol"
import { GENERIC, pickScript, type SiteScript } from "./registry"
import {
  ALLOW,
  BILLING_LINKS,
  BLOCKER_SELECTORS,
  DENY,
  NOT_YET,
  SUCCESS,
  SURVEY_ADVANCE,
  USER_FIELD,
} from "./patterns"

const MAX_CANCEL_CLICKS = 8
const MAX_BILLING_PAGES = 8
const SETTLE_MS = 400

export class NeedsUser extends Error {}

// One job per process, so the active site script is module state rather than
// a parameter threaded through every helper.
let script: SiteScript = GENERIC
const denied = (name: string) => DENY.test(name) || (script.deny?.test(name) ?? false)
const allowed = (name: string) => [...(script.allow ?? []), ...ALLOW].some((re) => re.test(name))

type Clickable = { idx: number; name: string; href: string | null }

async function settle(page: Page) {
  await page.waitForLoadState("domcontentloaded").catch(() => {})
  await page.waitForLoadState("networkidle", { timeout: 3000 }).catch(() => {})
  await page.waitForTimeout(SETTLE_MS)
}

async function bodyText(page: Page): Promise<string> {
  return (await page.locator("body").innerText().catch(() => "")).replace(/\s+/g, " ")
}

/** Visible buttons/links with their accessible-ish names, tagged for clicking. */
async function clickables(page: Page): Promise<Clickable[]> {
  return page.evaluate(() => {
    const out: Array<{ idx: number; name: string; href: string | null }> = []
    const els = document.querySelectorAll<HTMLElement>(
      'button, a[href], [role="button"], [role="link"], input[type="submit"], input[type="button"]',
    )
    let idx = 0
    for (const el of els) {
      const r = el.getBoundingClientRect()
      const style = getComputedStyle(el)
      const visible =
        r.width > 0 && r.height > 0 && style.visibility !== "hidden" && style.display !== "none" && Number(style.opacity) > 0.05
      if (!visible || (el as HTMLButtonElement).disabled) continue
      const name = (
        el.getAttribute("aria-label") ||
        el.innerText ||
        (el as HTMLInputElement).value ||
        el.getAttribute("title") ||
        ""
      )
        .replace(/\s+/g, " ")
        .trim()
      if (!name) continue
      el.setAttribute("data-sk-idx", String(idx))
      out.push({ idx, name, href: el instanceof HTMLAnchorElement ? el.href : null })
      idx++
    }
    return out
  })
}

async function click(page: Page, c: Clickable) {
  emit({ event: "step", step: "click", detail: c.name.slice(0, 80) })
  await page.locator(`[data-sk-idx="${c.idx}"]`).first().click({ timeout: 5000 })
  await settle(page)
}

/** Throws NeedsUser on CAPTCHA/2FA, or waits for the user if the browser is visible. */
async function checkBlockers(page: Page, job: Job) {
  const blocker = async () => {
    if (await page.locator(BLOCKER_SELECTORS.captcha).first().isVisible().catch(() => false)) return "CAPTCHA"
    if (await page.locator(BLOCKER_SELECTORS.otp).first().isVisible().catch(() => false)) return "two-factor code"
    return null
  }
  const found = await blocker()
  if (!found) return
  if (!job.headed) throw new NeedsUser(`${found} required; run again with a visible browser to finish by hand`)
  emit({ event: "step", step: "waiting_for_user", detail: `solve the ${found} in the browser window` })
  const deadline = Date.now() + 5 * 60_000
  while (Date.now() < deadline) {
    await page.waitForTimeout(1500)
    if (!(await blocker())) {
      await settle(page)
      return
    }
  }
  throw new NeedsUser(`${found} not completed in time`)
}

// ---------------------------------------------------------------------------
// Login
// ---------------------------------------------------------------------------

async function visible(page: Page, selector: string) {
  const loc = page.locator(selector).filter({ visible: true }).first()
  return (await loc.count()) > 0 ? loc : null
}

export async function login(page: Page, job: Job) {
  emit({ event: "step", step: "open_login" })
  await page.goto(job.login_url, { waitUntil: "domcontentloaded" })
  await settle(page)

  let password = await visible(page, 'input[type="password"]')
  const user = await visible(page, USER_FIELD)
  if (!password && !user) {
    emit({ event: "step", step: "session_reused" })
    return
  }
  if (user) await user.fill(job.username)
  if (!password && user) {
    // Two-step login: submit the identifier, then expect a password field.
    emit({ event: "step", step: "login_identifier" })
    await user.press("Enter")
    await settle(page)
    await checkBlockers(page, job)
    password = await visible(page, 'input[type="password"]')
    if (!password) throw new NeedsUser("login page did not show a password field after the username step")
  }
  emit({ event: "step", step: "login_password" })
  await password!.fill(job.password)
  await password!.press("Enter")
  await settle(page)
  await checkBlockers(page, job)
  if (await visible(page, 'input[type="password"]')) throw new Error("login failed: still on the password page (check the saved credentials)")
  emit({ event: "step", step: "logged_in" })
}

// ---------------------------------------------------------------------------
// Billing page discovery
// ---------------------------------------------------------------------------

/** A site script can recognise "call us to cancel" pages; there is nothing to click. */
async function checkOffline(page: Page) {
  if (!script.offline) return
  if (script.offline.pattern.test(await bodyText(page))) throw new NeedsUser(script.offline.message)
}

const isCancelControl = (name: string) => !denied(name) && allowed(name)

async function hasCancelControl(page: Page) {
  return (await clickables(page)).some((c) => isCancelControl(c.name))
}

export async function findBilling(page: Page, job: Job) {
  if (job.billing_url) {
    emit({ event: "step", step: "open_billing", detail: job.billing_url })
    await page.goto(job.billing_url, { waitUntil: "domcontentloaded" })
    await settle(page)
    await checkBlockers(page, job)
    if (await hasCancelControl(page)) return
  }
  const origin = new URL(page.url()).origin
  const visited = new Set<string>()
  // Best-first search over same-origin links that look like account/billing pages.
  const queue: Array<{ url: string; score: number }> = [{ url: page.url(), score: 0 }]
  while (queue.length && visited.size < MAX_BILLING_PAGES) {
    queue.sort((a, b) => b.score - a.score)
    const next = queue.shift()!
    if (visited.has(next.url)) continue
    visited.add(next.url)
    if (page.url() !== next.url) {
      await page.goto(next.url, { waitUntil: "domcontentloaded" })
      await settle(page)
    }
    emit({ event: "step", step: "scan", detail: new URL(page.url()).pathname })
    await checkBlockers(page, job)
    const controls = await clickables(page)
    if (controls.some((c) => isCancelControl(c.name))) {
      emit({ event: "step", step: "billing_found", detail: page.url() })
      return
    }
    await checkOffline(page)
    for (const c of controls) {
      if (!c.href || denied(c.name)) continue
      let u: URL
      try {
        u = new URL(c.href)
      } catch {
        continue
      }
      if (u.origin !== origin) continue
      u.hash = ""
      const score = BILLING_LINKS.reduce((s, [re, w]) => (re.test(c.name) ? Math.max(s, w) : s), 0)
      if (score > 0 && !visited.has(u.href)) queue.push({ url: u.href, score: next.score * 0.5 + score })
    }
  }
  throw new NeedsUser("could not find a billing or subscription page; set the billing URL for this subscription")
}

// ---------------------------------------------------------------------------
// Cancellation loop
// ---------------------------------------------------------------------------

async function answerSurvey(page: Page): Promise<boolean> {
  const radios = page.locator('input[type="radio"]').filter({ visible: true })
  if ((await radios.count()) === 0) return false
  if ((await page.locator('input[type="radio"]:checked').count()) > 0) return true
  const labels = await page.locator("label").filter({ has: page.locator('input[type="radio"]') }).all()
  for (const pref of [/\bother\b/i, /too expensive|cost|price/i, /don'?t use|no longer|not using/i]) {
    for (const l of labels) {
      if (pref.test(await l.innerText().catch(() => ""))) {
        await l.click()
        emit({ event: "step", step: "survey", detail: (await l.innerText()).trim().slice(0, 60) })
        return true
      }
    }
  }
  await radios.first().check()
  emit({ event: "step", step: "survey", detail: "first option" })
  return true
}

function pickControl(controls: Clickable[], survey: boolean): Clickable | null {
  for (const re of [...(script.allow ?? []), ...ALLOW]) {
    const hit = controls.find((c) => re.test(c.name) && !denied(c.name))
    if (hit) return hit
  }
  if (survey) return controls.find((c) => SURVEY_ADVANCE.test(c.name) && !denied(c.name)) ?? null
  return null
}

async function confirmed(page: Page): Promise<boolean> {
  const text = await bodyText(page)
  if (!(SUCCESS.test(text) || script.success?.test(text)) || NOT_YET.test(text)) return false
  return !(await hasCancelControl(page)) // a page still offering "cancel" hasn't finished
}

export async function cancelFlow(page: Page, job: Job): Promise<{ status: "cancelled" | "dry_run_ok"; detail: string }> {
  const seen = new Set<string>() // a page we've already acted on means the flow loops back
  for (let clicks = 0; clicks <= MAX_CANCEL_CLICKS; clicks++) {
    await checkBlockers(page, job)
    if (await confirmed(page)) {
      emit({ event: "step", step: "confirmed" })
      return { status: "cancelled", detail: (await bodyText(page)).slice(0, 200) }
    }
    if (clicks === MAX_CANCEL_CLICKS) break

    const survey = await answerSurvey(page)
    const controls = await clickables(page)
    const target = pickControl(controls, survey)
    if (!target) {
      await checkOffline(page)
      throw new NeedsUser(`no safe next step on ${new URL(page.url()).pathname}; finish by hand`)
    }
    if (job.dry_run) {
      emit({ event: "step", step: "dry_run_stop", detail: `would click "${target.name}"` })
      return { status: "dry_run_ok", detail: `found "${target.name}" on ${page.url()}` }
    }

    const fingerprint = `${page.url()}|${(await bodyText(page)).slice(0, 500)}`
    if (seen.has(fingerprint)) throw new NeedsUser(`flow loops back to ${new URL(page.url()).pathname} instead of confirming; finish by hand`)
    seen.add(fingerprint)
    await click(page, target)
  }
  throw new NeedsUser("no cancellation confirmation detected; check the account by hand")
}

export async function run(ctx: BrowserContext, job: Job) {
  const page = ctx.pages()[0] ?? (await ctx.newPage())
  page.setDefaultTimeout(15_000)
  script = pickScript(job.script_id, job.login_url)
  emit({ event: "step", step: "script", detail: script.id })
  // The default billing page only makes sense on the site's own host (not a test portal or mirror).
  if (!job.billing_url && script.billingUrl && script.matches(new URL(job.login_url).hostname.toLowerCase()))
    job = { ...job, billing_url: script.billingUrl }
  try {
    await login(page, job)
    await findBilling(page, job)
    const result = await cancelFlow(page, job)
    await page.screenshot({ path: job.evidence_path, fullPage: true })
    emit({ event: "evidence", path: job.evidence_path })
    emit({ event: "done", status: result.status, detail: result.detail })
  } catch (e) {
    // Capture where we stopped; useful for the user either way.
    await page.screenshot({ path: job.evidence_path, fullPage: true }).then(
      () => emit({ event: "evidence", path: job.evidence_path }),
      () => {},
    )
    throw e
  }
}
