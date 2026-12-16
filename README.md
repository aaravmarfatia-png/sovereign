# Sovereign

Local-first consumer defense: a Tauri 2 desktop app (Rust + React 18) and an MV3
browser extension (Plasmo). Product spec: [docs/PRD.md](docs/PRD.md). Install guide
for users: [docs/INSTALL.md](docs/INSTALL.md).

| Pillar | Where | What |
|---|---|---|
| F-01 Truth Lens | `src-tauri/src/truth_lens.rs`, `importer.rs`, `native_host.rs`, `apps/extension/contents/` | FTS5 trusted index, panel on Google/Bing via native messaging |
| F-02 SubKill | `src-tauri/src/subkill.rs`, `services/subkill-runner/` | job queue, Playwright sidecar, savings ledger |
| F-03 Local-First Core | `src-tauri/src/sync.rs` | JSON/Markdown library folder, 3-way merge, watcher, notes |
| F-04 Focus Shield | `apps/extension/lib/focus*.ts`, `tabs/blocked.tsx`, `options.tsx` | scheduled DNR blocking, 100-char typed unlock |
| F-05 Life Vault | `src-tauri/src/vault.rs`, `extract.rs` | PDF text / Tesseract OCR, regex fields, auto-filing |
| Licensing | `src-tauri/src/license.rs`, `tools/license/` | offline Ed25519 keys, tiers $20/$40/$50 |

## Develop

```sh
pnpm install
pnpm dev          # builds the sidecar launcher + native host, then `tauri dev`
pnpm ext:build    # extension → apps/extension/build/chrome-mv3-prod (load unpacked)
pnpm build        # release: official Node sidecar, release host, installers
```

Needs Rust ≥ 1.85, Node ≥ 22.18, pnpm 11; Google Chrome for SubKill; Tesseract for image OCR.

## Test

```sh
cd apps/desktop/src-tauri && cargo test                                   # unit + integration
cd apps/desktop/src-tauri && cargo test --release --test latency -- --nocapture  # p99 < 50 ms budget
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
