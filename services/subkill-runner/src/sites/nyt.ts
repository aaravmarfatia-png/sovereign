// The New York Times. Written from the publicly described flow (account page →
// "Cancel online"/"Cancel subscription" → retention offers → survey → confirm),
// and exercised against test/fixture-portal.mjs (`nyt` variants), NOT against
// the live site, which needs a real paying account and changes without notice.
// When the Times only offers phone or chat, the run ends as needs_user.

import type { SiteScript } from "../registry"

export const nyt: SiteScript = {
  id: "nyt",
  label: "The New York Times",
  matches: (host) => host === "nytimes.com" || host.endsWith(".nytimes.com"),
  billingUrl: "https://myaccount.nytimes.com/seg/subscription",
  allow: [/^cancel online$/i, /\bstart (my )?cancell?ation\b/i, /\bcancel (my )?subscription online\b/i],
  deny: /\b(chat|call|phone|talk)\b/i,
  offline: {
    pattern: /\b(call us|call to cancel|cancel(l?ation)? (by|over|via) (the )?(phone|chat)|chat with (us|an agent) to cancel)\b/i,
    message: "this subscription can only be cancelled by phone or chat; contact the provider",
  },
}
