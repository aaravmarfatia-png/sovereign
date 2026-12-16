// Per-site scripts. A script does not replace the generic flow: it tunes it
// with extra allow/deny patterns, and says when a site cannot be cancelled
// online at all. The hard guard rails (click budget, loop detection, success
// only on confirmation text, the global DENY list) always apply on top.

import { nyt } from "./sites/nyt"

export type SiteScript = {
  /** Stable id stored with the subscription (`script_id`). */
  id: string
  label: string
  /** Hostname test for auto-detection from the login URL. */
  matches: (host: string) => boolean
  /** Billing page to open first when the subscription has none saved. */
  billingUrl?: string
  /** Extra cancel-control labels, tried before the generic ones. */
  allow?: RegExp[]
  /** Extra labels that must never be clicked. */
  deny?: RegExp
  /** Extra confirmation text. */
  success?: RegExp
  /** Page text meaning "this cannot be cancelled online"; ends the run as needs_user. */
  offline?: { pattern: RegExp; message: string }
}

export const GENERIC: SiteScript = { id: "generic", label: "Generic", matches: () => false }

export const SCRIPTS: SiteScript[] = [nyt]

/**
 * `generic`/absent means "detect from the login host, else generic". Any other
 * id must exist: silently running the generic flow for a typo would hide it.
 */
export function pickScript(scriptId: string | null | undefined, loginUrl: string): SiteScript {
  if (scriptId && scriptId !== "generic") {
    const found = SCRIPTS.find((s) => s.id === scriptId)
    if (!found) throw new Error(`unknown script_id "${scriptId}"`)
    return found
  }
  const host = new URL(loginUrl).hostname.toLowerCase()
  return SCRIPTS.find((s) => s.matches(host)) ?? GENERIC
}
