// Auto-index extraction, run in an isolated world on pages from trusted
// domains. Returns the readable text, or null on pages with a password field
// or too little text. Same rules as apps/extension/lib/autoindex.ts.

const MIN_TEXT = 200

function extract(): { title: string; text: string } | null {
  if (document.querySelector('input[type="password"]')) return null
  const root = document.querySelector("article, main, [role=main], #mainbar, #content, .content") ?? document.body
  const text = ((root as HTMLElement | null)?.innerText ?? "").trim()
  return text.length < MIN_TEXT ? null : { title: document.title, text: text.slice(0, 200_000) }
}

;(globalThis as unknown as { __sovExtract: typeof extract }).__sovExtract = extract
