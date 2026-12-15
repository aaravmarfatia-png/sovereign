// Text heuristics for generic cancellation flows. Order matters in ALLOW:
// earlier patterns are more specific and win when several controls match.

export const ALLOW: RegExp[] = [
  /\bcancel (my |your |the )?(subscription|membership|plan|renewal)\b/i,
  /\b(continue|proceed) (to |with )?cancel(l?ation|l?ing)?\b/i,
  /\bi (still )?want to cancel\b/i,
  /\bno,? (thanks|thank you),? (i (still )?want to |just )?cancel\b/i,
  /\b(confirm|finish|complete) (my )?cancel(l?ation)?\b/i,
  /\byes,? cancel\b/i,
  /\bend (my )?(subscription|membership)\b/i,
  /\bturn off auto[- ]?renew(al)?\b/i,
  /\b(decline|reject) (the |this )?offer\b/i,
  /^no,? thanks\.?$/i,
]

/** On an exit-survey page (radio group present), a plain "Continue" is the way forward. */
export const SURVEY_ADVANCE = /^(continue|next|submit)\b/i

/** Never clicked, whatever else the label says. */
export const DENY =
  /\b(delete|close|remove|deactivate) (my |your )?account\b|\bupgrade\b|\b(switch|change) (my |your )?(plan|to)\b|\bdowngrade\b|\bpause\b|\b(accept|claim|redeem|get|take)\b.*\b(offer|discount|deal|off|free)\b|\bkeep (my |your )?(subscription|membership|plan|benefits)\b|\bstay\b|\bnever ?mind\b|\bgo back\b|\bdon'?t cancel\b|\b(buy|pay|purchase|subscribe)\b|\bstart (a |your )?(free )?trial\b|\b(add|update) payment\b/i

/** Links worth following when looking for the billing page, with a score. */
export const BILLING_LINKS: Array<[RegExp, number]> = [
  [/\b(manage|my|your) (subscription|membership|plan)s?\b/i, 5],
  [/\b(subscription|membership|billing)s?\b/i, 4],
  [/\bplan\b/i, 2],
  [/\b(account|settings|profile)\b/i, 1],
]

export const SUCCESS =
  /\b(has been|is now|was|successfully) cancel+ed\b|\bcancel+ation (is |has been )?(confirmed|complete|successful)\b|\byou('ve| have) cancel+ed\b|\bwon'?t be (charged|billed)\b|\bauto[- ]?renew(al)? (is |has been )?(off|turned off|disabled)\b/i

/** Retention screens describe the outcome conditionally; that is not a confirmation. */
export const NOT_YET = /\bif you cancel\b|\bare you sure\b|\bbefore you (go|cancel)\b/i

export const BLOCKER_SELECTORS = {
  captcha:
    'iframe[src*="recaptcha"], iframe[src*="hcaptcha"], iframe[src*="challenges.cloudflare.com"], [class*="captcha" i], [id*="captcha" i]',
  otp: 'input[autocomplete="one-time-code"], input[name*="otp" i], input[name*="2fa" i], input[id*="otp" i]',
}

export const USER_FIELD =
  'input[autocomplete="username"], input[autocomplete="email"], input[type="email"], input[name*="user" i], input[name*="email" i], input[name*="login" i], input[id*="user" i], input[id*="email" i]'
