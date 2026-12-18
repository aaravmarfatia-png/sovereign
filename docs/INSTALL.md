# Installing Sovereign

There are two ways to run Sovereign, and both are free to download:

- **Sovereign Browser**: a Chromium browser with all five tools built in. One download.
- **The desktop app + the Chrome extension**: if you'd rather keep your current browser.

They share one data folder, so only one can be open at a time. Either way you get a 14-day evaluation that has everything switched on. After that,
search, notes, Focus Shield and SubKill dry runs stay free, and a one-time license adds:

| Tier | Price | Adds |
|---|---|---|
| Starter | $20 | library sync through iCloud/Dropbox, Truth Lens bulk imports |
| Plus | $40 | everything in Starter + Life Vault auto-filing |
| Pro | $50 | everything + live SubKill cancellations |

## Sovereign Browser

Download `Sovereign-Browser-…` for your system from the GitHub Releases page
(on a Mac, `arm64` is Apple Silicon and `x64` is Intel).

**macOS.** Open the .dmg and drag Sovereign Browser into Applications. The first time,
right-click it → Open → Open. If macOS says the app "is damaged", run
`xattr -dr com.apple.quarantine "/Applications/Sovereign Browser.app"` in Terminal.

**Windows.** Run the installer; if SmartScreen warns you, click *More info* → *Run anyway*.

**Linux.** Install the .deb, or `chmod +x` the AppImage and run it.

No extension is needed. SubKill still uses your installed Google Chrome (see below).

## Desktop app

Download the installer for your system from the GitHub Releases page.

**macOS.** Builds are not notarized yet (Apple charges $99/year; we'll add it once
sales cover it). The first time, right-click Sovereign.app → Open → Open. If macOS
says the app "is damaged", run `xattr -dr com.apple.quarantine /Applications/Sovereign.app`
in Terminal; that only removes the download flag.

**Windows.** SmartScreen may say "Windows protected your PC". Click *More info* →
*Run anyway*. (Code signing comes later, for the same reason.)

**Linux.** Use the AppImage or .deb.

### Optional tools

- **Google Chrome** is required for SubKill, which drives your installed Chrome
  with a separate profile per subscription. It doesn't use your normal profile.
- **Tesseract OCR** lets Life Vault read images (photos, PNG/JPG scans). PDFs with
  a text layer work without it.
  macOS: `brew install tesseract` · Windows: the UB-Mannheim installer · Linux: `apt install tesseract-ocr`.

## Browser extension

Until the Chrome Web Store listing exists (it costs $5, coming soon), install it unpacked:

1. Download `sovereign-extension.zip` from the release and unzip it.
2. Open `chrome://extensions`, turn on *Developer mode*, click *Load unpacked*, pick the folder.
3. Open the Sovereign desktop app once so the extension can find it (this registers
   the native messaging host).

Firefox and Edge Add-ons listings are free and are planned.

## Syncing between computers

Settings → Library → *choose folder…* and pick a folder inside iCloud Drive or
Dropbox. Do the same on your other computer and pick the same folder. Passwords
are never written there; re-enter them on each computer (they live in that
computer's keychain).

## License keys

Paste the `SOV1-…` key from your receipt into Settings → License. Keys are checked
on your computer; the app never contacts a license server.
