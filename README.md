# Sovereign

Local-first consumer defense: **Sovereign Browser** (Chromium via Electron, with every
pillar built in), a Tauri 2 desktop app (Rust + React 18) and an MV3 browser extension
(Plasmo). All three share one Rust core and one database. Product spec: [docs/PRD.md](docs/PRD.md). Install guide
for users: [docs/INSTALL.md](docs/INSTALL.md).

| Pillar | Where | What |
|---|---|---|
| F-01 Truth Lens | `src-tauri/src/truth_lens.rs`, `importer.rs`, `native_host.rs`, `apps/extension/contents/` | FTS5 trusted index, panel on Google/Bing via native messaging |
| F-02 SubKill | `src-tauri/src/subkill.rs`, `services/subkill-runner/` | job queue, Playwright sidecar, savings ledger |
| F-03 Local-First Core | `src-tauri/src/sync.rs` | JSON/Markdown library folder, 3-way merge, watcher, notes |
| F-04 Focus Shield | `apps/browser/src/main/focus.ts`, `apps/extension/lib/focus*.ts`, `tabs/blocked.tsx`, `options.tsx` | scheduled DNR blocking, 100-char typed unlock |
| F-05 Life Vault | `src-tauri/src/vault.rs`, `extract.rs` | PDF text / Tesseract OCR, regex fields, auto-filing |
| Licensing | `src-tauri/src/license.rs`, `tools/license/` | offline Ed25519 keys, tiers $20/$40/$50 |

## Sovereign Browser (`apps/browser`)

A Chromium browser with the five pillars built in, no extension needed:

- **Truth Lens:** Verified Human Results panel on Google/Bing, trusted results marked and
  untrusted ones dimmed, a `✓ trusted` badge in the address bar, optional auto-indexing of
  pages you read on trusted sites (off by default), and live local results on the new tab page.
- **SubKill:** opening a site you track shows "Cancel <service>?" in the toolbar; the sidebar
  runs the same cancellation queue and Playwright runner as the desktop app.
- **Focus Shield:** enforced on the browser's own network stack (redirect to the 100-character
  challenge; embeds and XHR cancelled), with the extension's rules and tests.
- **Life Vault:** downloaded PDFs and images are filed automatically; drag files onto the sidebar.
- **Local-first core:** notes, the synced library folder and licensing, same data as the desktop app.

How it fits together: the Electron main process spawns `sovereign-core`
(`apps/desktop/src-tauri/src/bin/sovereign-core.rs`), which boots the same core as the desktop
app (`core.rs`) and serves every command over stdio (`core_rpc.rs`). The sidebar reuses the
desktop React views unchanged; their Tauri imports resolve to shims over the Electron bridge
(`apps/browser/src/renderer/shim/`). Web tabs are sandboxed with no bridge; only top-level
`sovereign://` pages may call the core, checked in the main process.

```sh
pnpm browser          # builds sovereign-core + the browser, then launches it
pnpm browser:build    # installable app: apps/browser/release/ (.dmg, .exe, .AppImage, .deb)
```

`browser:build` bundles a release `sovereign-core` and the SubKill runner inside the app
(`apps/browser/stage.mjs`, `electron-builder.yml`). Mac builds are ad-hoc signed until there
is an Apple Developer ID, so the first launch needs right-click > Open. Every `v*` tag also
builds the browser installers next to the desktop app's in the release workflow.

The browser and the desktop app share one data folder and lock it: only one of them can
run at a time (the other explains why). The extension's native host is unaffected.

Shortcuts: ⌘T/⌘W/⌘L tabs and address bar, ⇧⌘S sidebar, ⇧⌘1–5 pillars, ⌘, settings.

## Develop

```sh
pnpm install
pnpm dev          # builds the sidecar launcher + native host, then `tauri dev`
pnpm ext:build    # extension → apps/extension/build/chrome-mv3-prod (load unpacked)
pnpm build        # release: official Node sidecar, release host, installers
```

Needs Rust ≥ 1.89, Node ≥ 22.18, pnpm 11; Google Chrome for SubKill; Tesseract for image OCR.

## Test

```sh
cd apps/desktop/src-tauri && cargo test                                   # unit + integration
cd apps/desktop/src-tauri && cargo test --release --test latency -- --nocapture  # p99 < 50 ms budget
pnpm --filter @sovereign/browser test         # address bar, Truth Lens matching
pnpm --filter @sovereign/extension test       # Focus Shield logic
pnpm --filter @sovereign/extension test:e2e   # Focus Shield in real Chromium (after ext:build)
pnpm --filter @sovereign/subkill-runner test  # SubKill flows against a hostile fixture portal
```

CI runs all of these: `.github/workflows/ci.yml`.

## Selling licenses

```sh
node tools/license/keygen.mjs          # once; private key goes to ~/.sovereign-license (never commit it)
node tools/license/issue.mjs --name "Buyer" --tier plus --order ORDER-123   # per sale → SOV1-… key (starter|plus|pro)
```

The public key is embedded in `license.rs`. Regenerating the keypair invalidates every key sold.

## Rules

No `unwrap()` in production Rust. No external LLM APIs. No telemetry. Keyboard-first UI, no animations.
