# FAQ (for the website, store listings and replies)

**Is my data sent anywhere?**
No. There's no account and no telemetry. The only network traffic is what you start: SubKill's browser visiting your subscription site, and optional Hacker News / Stack Exchange imports.

**Where are my passwords?**
In your operating system's keychain (macOS Keychain, Windows Credential Manager, Linux Secret Service). They're never written to the library folder and never synced.

**How does sync work without a server?**
You pick a folder, usually inside iCloud Drive or Dropbox. Sovereign keeps your settings, notes, subscriptions and savings ledger there as plain files. Your other computer reads the same folder.

**Will SubKill really cancel my subscription?**
It tries, in a real browser, and only reports success when the site shows a confirmation. If it hits a CAPTCHA, 2FA or a "call us to cancel" page, it stops and tells you what's left. Run a dry run first: it finds the cancel button without clicking it.

**Which sites does SubKill support?**
Any site with an online cancel flow, using its generic mode, plus site-specific scripts for some services. It needs Google Chrome installed.

**What do the tiers include?**
Starter ($20): library sync and Truth Lens imports. Plus ($40): adds Life Vault auto-filing. Pro ($50): adds live SubKill cancellations. All one-time. After the 14-day trial, search, notes, Focus Shield and SubKill dry runs stay free.

**Can I upgrade later?**
Yes. Buy the higher tier and paste the new key.

**Does it work offline?**
Everything except SubKill runs and imports.

**Why is macOS warning me about the app?**
It isn't notarized yet (Apple charges $99/year). Right-click → Open the first time. See the install guide.

**Can I disable Focus Shield?**
Outside focus hours, yes. During them, loosening anything requires typing the 100-character unlock string.

**Refunds?**
Yes, within 30 days. Email us. (Set the same policy in the payment provider before paid launch.)
