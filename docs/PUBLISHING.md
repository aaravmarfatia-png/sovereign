# Publishing Sovereign

The launch plan costs $0 up front (PRD A.1). Do these in order.

## 0. Before anything

- Back up `~/.sovereign-license/` (the private signing key and your creator key) to
  a USB stick or password manager. If you lose `private.pem` you can't issue keys;
  if it leaks, anyone can. Never commit it.
- Merge the v1 pull request into `main`.

## 1. Decide what's public

GitHub's free plan only serves **Pages websites** and **downloadable release
files** from public repositories. Release files in a private repo can't be
downloaded by customers. Pick one:

- **A. Make `sovereign` public.** Simplest. Unlimited free CI. Anyone can read
  and build the code; most buyers still pay for the convenience and the keys.
- **B. Keep the code private.** Create a second, public repo (e.g. `sovereign-app`)
  that holds only the website and the release files. Upload installers there.
  Builds in the private repo use your 2,000 free Actions minutes a month, and
  macOS minutes count 10×, so one full release costs a few hundred minutes.

## 2. Payments (Lemon Squeezy, no monthly fee)

Lemon Squeezy is the "merchant of record": it charges the card, handles sales
tax and VAT worldwide, and pays you out. It takes about 5% + 50¢ a sale, with
no monthly fee. (Stripe Payment Links also work, but sales tax becomes your job.)

> Payment companies require the account holder to be **18 or older** and verify
> identity and a bank account for payouts. If you're under 18, a parent or
> guardian has to open the account.

1. Sign up at lemonsqueezy.com and create a store.
2. Create one product, **Sovereign**, with three variants:
   Starter $20 · Plus $40 · Pro $50, all "single payment". Mention in the
   description that the key arrives by email within 24 hours.
3. Copy each variant's checkout link.
4. In `site/index.html`, replace the `#buy`, `#buy-starter`, `#buy-plus` and
   `#buy-pro` links with those checkout links, and `OWNER` with your GitHub
   username (also in `docs/INSTALL.md`).

### Sending keys (manual at first)

For each order email from Lemon Squeezy:

```sh
node tools/license/issue.mjs --name "Buyer Name" --tier plus --order "LS-1234"
```

Reply to the buyer with the `SOV1-…` key and the download link. Keep a
spreadsheet of order → key id. Once sales justify it, automate this with a
Lemon Squeezy webhook, though that needs a small server or serverless function
holding the private key.

Your own key (Pro, free) is in `~/.sovereign-license/creator-license.txt`.
Paste it into Settings → License.

## 3. Build and release installers

```sh
git checkout main && git pull
git tag v1.0.0
git push origin v1.0.0
```

The `release` workflow builds macOS (Apple Silicon and Intel), Windows and Linux
installers plus `sovereign-extension.zip`, and attaches them to a **draft**
release. Open GitHub → Releases, check the files, write notes, click **Publish**.
(With option B, download the files from the draft and upload them to the public repo's release.)

Builds are **not code-signed** yet, so users see Gatekeeper / SmartScreen warnings.
`docs/INSTALL.md` explains how to open the app anyway. Add signing once revenue
covers it: Apple Developer Program ($99/year) for notarization, and a
Windows code-signing certificate.

## 4. Website (GitHub Pages)

Pages can serve a branch's root or its `/docs` folder, not `/site`, so publish
the `site/` folder as its own branch:

```sh
git subtree push --prefix site origin gh-pages
```

Then, in the public repo: Settings → Pages → *Deploy from a branch* → `gh-pages` / root.
The site appears at
`https://<username>.github.io/<repo>/`. A custom domain is optional (~$10/year).

## 5. Browser extension

- **Now, free:** customers load `sovereign-extension.zip` unpacked (steps in INSTALL.md).
- **Edge Add-ons: free.** Register at partner.microsoft.com, upload the zip.
- **Chrome Web Store: $5 one time.** Register at the developer dashboard, upload the
  zip *without* the `"key"` field (the store assigns its own ID). Then add the
  store's extension ID to `allowed_origins` in
  `apps/desktop/src-tauri/src/native_host.rs` (`EXTENSION_ID` is the unpacked
  one; allow both) and ship an app update, or the store build can't talk to the app.
- Store reviews ask why each permission is needed: nativeMessaging (talk to the
  local app), declarativeNetRequest (Focus Shield), optional host permissions
  (auto-index trusted sites; Focus Shield's unlock page).

## 6. Launch

1. Private beta: offer free Pro keys to 10–20 people from r/privacy and r/selfhosted
   (drafts in `docs/marketing/reddit.md`). Read each subreddit's rules first.
2. Fix what they hit; tag `v1.0.1`.
3. Show HN (`docs/marketing/show-hn.md`): weekday morning US time, stay in the thread to answer.
4. Product Hunt (`docs/marketing/product-hunt.md`) a week or two later, with screenshots.

Paid users are counted from Lemon Squeezy's sales page. The app never reports anything.
