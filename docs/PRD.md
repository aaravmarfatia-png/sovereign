# Product Requirements Document (PRD): Sovereign v1.0

| Meta | Details |
|---|---|
| Author | Principal Systems Architect |
| Status | Draft |
| Target Release | Q4 2027 |
| Last Updated | December 14, 2026 |

## 1. Executive Summary

Sovereign is a unified, local-first consumer defense software suite designed to protect users from the modern hostile internet. It directly solves the five compounding crises of the digital age: AI search slop, predatory subscriptions, cloud software bloat, algorithmic addiction, and fragmented personal bureaucracy. By leveraging local databases, headless browser automation, and on-device machine learning, Sovereign delivers a fast, private, zero-cloud ecosystem where the user truly owns their data and attention.

## 2. Objective & Goals

- **Primary Goal:** Successfully launch the Sovereign desktop app and companion browser extension bundle, achieving 10,000 paid active users within the first 6 months.
- **Secondary Goal:** Maintain a sub-50ms interaction latency across all core features to establish a reputation for unparalleled speed.
- **Strategic Alignment:** Build an insurmountable "trust moat" by strictly avoiding ad-supported models and cloud data harvesting, relying entirely on a one-time license or flat-fee subscription.

## 3. Target Audience & Problem Statement

- **Target User:** Developers, researchers, students, remote workers, privacy advocates, and digital minimalists.
- **User Pain Point:** The internet has become actively hostile. Users waste hours sifting through AI-generated SEO spam, lose hundreds of dollars to hidden subscription dark patterns, suffer from algorithmic focus-hijacking, and lack ownership of their bloated, cloud-locked personal documents.
- **Our Solution:** An integrated, local-first application and browser extension that actively filters search results, automates subscription cancellations, blocks addictive algorithms with high friction, and intelligently organizes local life documents offline.

## 4. Scope & Requirements

### Functional Requirements

| Req ID | Requirement | Priority |
|---|---|---|
| F-01 | **The Truth Lens:** Inject a "Verified Human Results" panel into Google/Bing searches using a local SQLite FTS5 whitelist index of pre-2023 web archives and vetted forums. | P0 (Must Have) |
| F-02 | **SubKill:** Execute headless Playwright scripts locally to navigate corporate cancellation flows and dark patterns on the user's behalf. | P0 (Must Have) |
| F-03 | **Local-First Core:** Store all configuration, notes, and state locally in plain Markdown/JSON, synced implicitly via the user's existing iCloud/Dropbox folder. | P0 (Must Have) |
| F-04 | **Focus Shield:** Block social media network requests via extension APIs during work hours, requiring a high-friction physical action (e.g., typing a 100-character string) to bypass. | P1 (Should Have) |
| F-05 | **The Life Vault:** Provide a drag-and-drop UI that uses local Tesseract OCR and regex to extract dates, amounts, and categories from PDFs/images, automatically renaming and organizing them. | P1 (Should Have) |

### Non-Functional Requirements

- **Architecture:** Monorepo using Tauri 2.0 (Rust backend), React 18/TypeScript frontend, and Plasmo for the MV3 browser extension.
- **Performance:** All local file reads/writes and UI state updates must execute in under 50 milliseconds.
- **Privacy & Security:** Zero cloud telemetry. All document parsing (OCR/ONNX) and headless automation must run strictly on the user's local hardware. Credentials must be stored in the OS-native secure enclave (Keyring/Keychain).
- **Offline Capability:** 100% of features (except active web automation and search) must function without an internet connection.

## 5. User Stories

- As a researcher, I want to search the web without AI slop, so that I can find genuine human answers and pre-2023 data immediately.
- As a consumer, I want a tool to automatically navigate the New York Times cancellation portal, so that I don't get trapped by guilt-trip screens or hidden phone numbers.
- As a student with ADHD, I want my browser to aggressively block TikTok and require me to type a massive string of random text to unlock it, so that my willpower isn't solely responsible for my focus.
- As a freelancer, I want to drag messy medical bills into a folder and have them instantly renamed with the date and dollar amount, so that I don't procrastinate on my digital admin.

## 6. Out of Scope

- Native iOS and Android mobile applications (defer to v2.0; users will rely on standard cloud folder syncing for mobile file access in v1.0).
- Proprietary cloud hosting or multi-device sync servers (Sovereign relies on the user's own file system and existing iCloud/Dropbox).
- Integration with external LLM APIs like OpenAI or Anthropic (all intelligence must be lightweight and run locally).

## 7. Dependencies & Assumptions

- **Dependencies:** Requires Tauri 2.0 stable release and Plasmo framework compatibility with latest Manifest V3 browser updates.
- **Assumptions:** Users have sufficient local disk space for their document vault and are comfortable installing a companion browser extension alongside a desktop app.

## 8. Go-To-Market (GTM) & Launch Strategy

- **Pricing:** $50 one-time perpetual license for the v1.0 desktop/extension bundle, positioning it as an investment that pays for itself after one canceled subscription.
- **Early Access:** Private beta distributed via Hacker News and privacy-focused subreddits (e.g., r/privacy, r/selfhosted).
- **Launch:** Product Hunt launch emphasizing the "Consumer Defense" angle, backed by a manifesto on the death of the usable internet.

## 9. Success Metrics (KPIs)

| Metric | Target |
|---|---|
| Active Installations | 10,000 paid users within 6 months |
| Value Generated | > $500,000 in saved subscription fees for users via SubKill |
| System Performance | 99th percentile interaction latency < 50ms |

---

## Addendum A: Decisions (December 14, 2026)

### A.1 Launch cost constraint: $0
The $50 one-time price stays, but launching must cost the founder $0 up front:
- **Payments:** a merchant-of-record or payment processor with no monthly fee (e.g. Polar, Paddle or Stripe Payment Links; Lemon Squeezy closed sign-ups and stops processing payments on March 31, 2027), paid only as a per-sale percentage.
- **Distribution:** GitHub Releases for desktop installers; Chrome Web Store needs a one-time $5 developer fee, so ship the extension as a downloadable/unpacked build or via Edge Add-ons/Firefox AMO (free) until revenue covers it.
- **Licensing:** offline-verifiable license keys (Ed25519-signed payload, public key embedded in the app). No license server.
- **No servers of any kind.** Website on GitHub Pages. No paid code signing at launch (document the macOS Gatekeeper / Windows SmartScreen workaround; add signing once revenue covers it).

### A.2 Measuring KPIs without telemetry (Privacy NFR wins)
- **Paid users:** counted from the payment processor's sales records, never from the app.
- **Value generated:** SubKill keeps a local "money saved" ledger (cancelled subscription amount × remaining billing cycles in the first year). Users may voluntarily share it; it is never transmitted automatically.
- **p99 < 50ms:** measured by an in-repo benchmark suite run in CI and on release machines, not by field telemetry.

### A.3 Implementation status at handoff
Already built and tested in this repo. Extend, don't replace:
- Monorepo scaffold (Tauri 2 + React 18 + Vite + Tailwind 4 + Zustand; Plasmo MV3 extension; SubKill Node sidecar).
- SQLite schema with FTS5 (`apps/desktop/src-tauri/migrations/`), Rust models, typed `AppError`, OS-keychain `CredentialStore`.
- **F-01 Truth Lens: done.** FTS5 search with trust-weighted ranking (`truth_lens.rs`), native-messaging host binary (`sovereign-host`), extension panel + result marking on Google/Bing, auto-index of visited trusted pages, HN/Stack Exchange bulk import, desktop Search/Domains/Import tabs.
- **F-02 SubKill: runner done, app integration not.** `services/subkill-runner` (Playwright, generic login → billing → cancel flow with allow/deny lists, 7 passing e2e tests against `test/fixture-portal.mjs`). Remaining: Rust job queue + sidecar spawning (`subkill.rs`), Tauri commands, SubKill UI, money-saved ledger, per-site script registry (first: New York Times), release packaging of the sidecar (official Node binary + resources).
- **F-03, F-04, F-05: not started.**
- Coding standards: no `unwrap()` in production Rust, no external LLM APIs, minimalist keyboard-driven UI, no animations.

---

## Addendum B: Pricing tiers (December 16, 2026)

Replaces the single $50 price in §8 and A.1. All one-time, offline Ed25519 keys carry a `tier`:

| Tier | Price | Unlocks |
|---|---|---|
| Starter | $20 | library sync folder (F-03 move to iCloud/Dropbox), Truth Lens bulk import |
| Plus | $40 | + Life Vault auto-filing (F-05 drop/inbox ingest) |
| Pro | $50 | + live SubKill cancellations (F-02). Keys issued before tiers count as Pro. |

14-day evaluation unlocks everything. Afterwards, free: Truth Lens search, notes, Focus Shield
(runs in the extension and cannot be gated), SubKill dry runs, browsing filed documents.
Policy lives in `license.rs` (`Feature::min_tier`).
