# Community posts (private beta)

Read each subreddit's self-promotion rules first; most want you to be a regular
participant and to label the post. Offer beta keys, don't just drop a link.

## r/privacy

**Title:** I built a local-only alternative to "privacy" subscription services: no account, no telemetry, data in plain files

Body: what it does (four tools, one paragraph), then the privacy specifics:
no network traffic except what you start (SubKill's browser visiting your
subscription site, optional HN/Stack Exchange imports); passwords in the OS
keychain, passed to the automation over stdin; library = JSON/Markdown you can
read; no license server (offline signed keys). Ask: what would you need to see to
trust it (e.g. a reproducible build, a network-traffic audit)?

## r/selfhosted

**Title:** Sovereign: a desktop app whose "server" is your Dropbox/iCloud folder

Body: lead with the sync design. SQLite is a local index only; the source of
truth is JSON/Markdown in a folder you choose; three-way merge so a domain added
on one machine isn't deleted by an older file from another; the Vault is just
folders of renamed PDFs you can browse without the app. Ask for feedback on
Syncthing/Nextcloud folders (untested so far).
