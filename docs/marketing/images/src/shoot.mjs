import { chromium } from "/Users/aaravmarfatia/Documents/AI/sovereign/apps/extension/node_modules/playwright-core/index.mjs"
const out = process.argv[2]
const exe = "/Users/aaravmarfatia/Library/Caches/ms-playwright/chromium-1255/chrome-mac-arm64/Google Chrome for Testing.app/Contents/MacOS/Google Chrome for Testing"
const b = await chromium.launch({ executablePath: exe })
const p = await b.newPage({ viewport: { width: 1400, height: 900 }, deviceScaleFactor: 1 })
await p.goto("file://" + process.cwd() + "/frames.html")
await p.evaluate(() => document.fonts.ready)
for (const id of ["og", "ph-subkill", "ph-vault", "ph-focus", "ph-library", "square"]) {
  await p.locator("#" + id).screenshot({ path: `${out}/${id}.png` })
}
// overflow check: any text element extending past its frame?
const bad = await p.evaluate(() => [...document.querySelectorAll(".frame")].flatMap(f => {
  const fr = f.getBoundingClientRect()
  return [...f.querySelectorAll("*")].filter(e => { const r = e.getBoundingClientRect(); return r.width && (r.right > fr.right - 40 || r.bottom > fr.bottom - 30 || r.left < fr.left + 40) }).map(e => f.id + ":" + (e.textContent || e.className).slice(0, 30))
}))
console.log("edge issues:", bad.length ? bad : "none")
await b.close()
