# Show HN draft

**Title:** Show HN: Sovereign – local-first app that cancels subscriptions, files bills, and filters search slop

**Body:**

I got tired of three things: search results written for the algorithm, cancellation
flows built to stop you, and a downloads folder full of unnamed PDFs. So I built one
desktop app (Tauri/Rust + React) and a browser extension that deal with them locally.

What it does:

- Truth Lens: an SQLite FTS5 index of trusted sites (you can bulk-import Hacker News
  and Stack Exchange) shown as a panel beside Google/Bing results. The extension talks
  to the app over native messaging; nothing goes to a server.
- SubKill: Playwright drives your installed Chrome through login → billing → cancel.
  It has allow/deny lists for button text, so it won't click "Keep my plan", it treats
  "your plan will end on … if you cancel" as not-a-confirmation, and it stops and asks
  you on CAPTCHA, 2FA or phone-only flows. Credentials live in the OS keychain and reach
  the runner over stdin. The e2e suite runs against a deliberately hostile fake portal.
- Focus Shield: declarativeNetRequest rules on a schedule. Unlocking means typing a
  fresh 100-character random string (paste blocked); you can't loosen settings while
  it's up.
- Life Vault: drop PDFs/images; PDF text layer or local Tesseract → regex for dates,
  amounts and document type → `2026-04-15_Medical_Bill_USD150.00.pdf`. Originals are
  never touched; unsure ones go to a review list.
- All user state is JSON/Markdown in a folder you choose, so iCloud/Dropbox does the
  sync. SQLite stays local as an index (syncing a WAL file through Dropbox ends badly).

Numbers: core local operations (search, lists, saves) are p99 under 50 ms in a release-build
benchmark on a seeded 50k-page index (search ~26 ms p99). The worst case, a query of only the
most common terms, is ~110 ms p99 and the benchmark reports it as such. Zero telemetry; the only network traffic is what you start.

Pricing is one-time with offline Ed25519-signed keys (no license server to shut down):
$20 Starter (library sync, imports), $40 Plus (+ Life Vault auto-filing), $50 Pro (+ live
SubKill). 14-day evaluation with everything; afterwards search, notes, Focus Shield and
SubKill dry runs stay free.

Known limits: SubKill needs Google Chrome installed; scanned PDFs without a text layer
go to review (images OCR fine); macOS builds aren't notarized yet, so first launch needs
right-click → Open.

Happy to answer anything about the Playwright guard rails or the sync design.
