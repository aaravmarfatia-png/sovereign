// Sovereign Browser: main process.
//
// Chromium (via Electron) with the Sovereign pillars built in:
//  - Truth Lens: Verified Human Results injected on Google/Bing; trusted-site
//    badge in the address bar; pages you read on trusted sites auto-indexed.
//  - SubKill: tracked subscriptions are recognised while you browse; the
//    cancellation runner is driven by the Rust core.
//  - Focus Shield: enforced on the browser's own network stack.
//  - Life Vault: downloaded PDFs/images are filed; drag-drop into the sidebar.
//  - Local-first core: notes and the synced library, same data as the desktop app.
//
// Security model: web pages run in sandboxed, context-isolated tabs with no
// bridge. Only our own sovereign:// pages (top frame) may call `sov:invoke`,
// and the main process checks that on every call.

import { existsSync, readFileSync } from "node:fs"
import path from "node:path"
import { fileURLToPath, pathToFileURL } from "node:url"

import {
  app,
  BaseWindow,
  clipboard,
  dialog,
  ipcMain,
  Menu,
  net,
  protocol,
  session,
  shell,
  WebContentsView,
  type IpcMainInvokeEvent,
  type MenuItemConstructorOptions,
  type WebContents,
} from "electron"

import { Core, locateBinaries } from "./core"
import { BLOCKED_PAGE, FocusShield } from "./focus"
import { isTrustedHost, resolveInput, searchQuery, siteOf } from "./omnibox"
import { DEFAULT_SETTINGS, JsonFile, sanitizeSettings, type BrowserSettings } from "./store"

const here = path.dirname(fileURLToPath(import.meta.url))
const DIST = path.resolve(here, "..")
const RENDERER = path.join(DIST, "renderer")
const NEW_TAB = "sovereign://app/newtab.html"
const CHROME_H = 78
const PANEL_W = 460
const AUTO_INDEX_DWELL_MS = 4000
const SKIP_INDEX_PATH = /\/(login|log-in|signin|sign-in|signup|register|account|settings|checkout|cart|auth|oauth)\b/i
const VAULT_EXT = /\.(pdf|png|jpe?g|heic|tiff?|webp)$/i
const TRUTH_WORLD = 1001

app.setName("Sovereign")
// A separate browser profile (tests, or a second identity). The core's data dir is SOVEREIGN_DATA_DIR.
if (process.env.SOVEREIGN_PROFILE_DIR) {
  app.setPath("userData", process.env.SOVEREIGN_PROFILE_DIR)
  app.setPath("downloads", path.join(process.env.SOVEREIGN_PROFILE_DIR, "Downloads"))
}
protocol.registerSchemesAsPrivileged([
  { scheme: "sovereign", privileges: { standard: true, secure: true, supportFetchAPI: true, codeCache: true } },
])

// ---------------------------------------------------------------------------
// State
// ---------------------------------------------------------------------------

type TabInfo = { id: number; title: string; url: string; favicon: string | null; loading: boolean; error: string | null }
type Tab = TabInfo & { view: WebContentsView; indexTimer: NodeJS.Timeout | null }

let win: BaseWindow | null = null
let chromeView: WebContentsView | null = null
let panelView: WebContentsView | null = null
const tabs: Tab[] = []
let activeId = -1
let nextTabId = 1
let panelOpen = false
let panelPillar = "truth"
let toast: string | null = null
let coreError: string | null = null

let trusted = new Set<string>()
type Sub = { id: string; service_name: string; login_url: string; billing_url: string | null; status: string }
let subs: Sub[] = []

const userDir = () => app.getPath("userData")
let settingsFile: JsonFile<BrowserSettings>
let settings: BrowserSettings = DEFAULT_SETTINGS
let focus: FocusShield
let core: Core

const truthBundle = () => readFileSync(path.join(DIST, "inject/truthlens.js"), "utf8")
const extractBundle = () => readFileSync(path.join(DIST, "inject/extract.js"), "utf8")

// ---------------------------------------------------------------------------
// Broadcast to our own pages
// ---------------------------------------------------------------------------

function ourPages(): WebContents[] {
  const out: WebContents[] = []
  if (chromeView) out.push(chromeView.webContents)
  if (panelView) out.push(panelView.webContents)
  for (const t of tabs) if (t.view.webContents.getURL().startsWith("sovereign://")) out.push(t.view.webContents)
  return out.filter((w) => !w.isDestroyed())
}

function broadcast(event: string, payload: unknown) {
  for (const w of ourPages()) w.send("sov:event", event, payload)
}

function activeTab(): Tab | undefined {
  return tabs.find((t) => t.id === activeId)
}

function browserState() {
  const t = activeTab()
  const wc = t?.view.webContents
  let host = ""
  try {
    if (t && /^https?:/.test(t.url)) host = new URL(t.url).hostname
  } catch {
    // ignore
  }
  const site = t ? siteOf(t.url) : null
  const sub = site && /^https?:/.test(t?.url ?? "")
    ? subs.find((s) => s.status !== "cancelled" && [s.login_url, s.billing_url].some((u) => u && siteOf(u) === site))
    : undefined
  return {
    tabs: tabs.map(({ id, title, url, favicon, loading, error }) => ({ id, title, url, favicon, loading, error })),
    activeId,
    canBack: wc?.navigationHistory.canGoBack() ?? false,
    canForward: wc?.navigationHistory.canGoForward() ?? false,
    trusted: host ? isTrustedHost(host, trusted) : false,
    subscription: sub ? { id: sub.id, service: sub.service_name } : null,
    focusActive: focus.state().active,
    panelOpen,
    panelPillar,
    toast: toast ?? coreError,
  }
}

let stateQueued = false
function pushState() {
  if (stateQueued) return
  stateQueued = true
  setImmediate(() => {
    stateQueued = false
    broadcast("browser-state", browserState())
  })
}

function showToast(msg: string) {
  toast = msg
  pushState()
  setTimeout(() => {
    if (toast === msg) {
      toast = null
      pushState()
    }
  }, 6000)
}

// ---------------------------------------------------------------------------
// Layout
// ---------------------------------------------------------------------------

function layout() {
  if (!win || !chromeView || !panelView) return
  const { width, height } = win.getContentBounds()
  chromeView.setBounds({ x: 0, y: 0, width, height: CHROME_H })
  const pw = panelOpen ? Math.min(PANEL_W, Math.floor(width * 0.6)) : 0
  panelView.setBounds({ x: width - pw, y: CHROME_H, width: pw, height: height - CHROME_H })
  panelView.setVisible(panelOpen)
  for (const t of tabs) {
    t.view.setBounds({ x: 0, y: CHROME_H, width: width - pw, height: height - CHROME_H })
    t.view.setVisible(t.id === activeId)
  }
}

// ---------------------------------------------------------------------------
// Tabs
// ---------------------------------------------------------------------------

const preload = () => path.join(DIST, "preload/ui.cjs")

function newTab(url = NEW_TAB, activate = true): Tab {
  const view = new WebContentsView({
    webPreferences: {
      preload: preload(), // exposes nothing unless the page is a sovereign:// page
      sandbox: true,
      contextIsolation: true,
      nodeIntegration: false,
      webviewTag: false,
      spellcheck: true,
    },
  })
  view.setBackgroundColor("#ffffff")
  const tab: Tab = { id: nextTabId++, title: "New Tab", url, favicon: null, loading: false, error: null, view, indexTimer: null }
  tabs.push(tab)
  win?.contentView.addChildView(view, 0) // below the chrome and panel
  wireTab(tab)
  void view.webContents.loadURL(url).catch(() => undefined)
  if (activate) activate_(tab.id)
  else layout()
  pushState()
  return tab
}

function activate_(id: number) {
  if (!tabs.some((t) => t.id === id)) return
  activeId = id
  layout()
  const t = activeTab()
  if (t && t.url !== NEW_TAB) t.view.webContents.focus()
  else focusOmnibox()
  pushState()
}

function closeTab(id: number) {
  const i = tabs.findIndex((t) => t.id === id)
  if (i < 0) return
  const [t] = tabs.splice(i, 1)
  if (!t) return
  if (t.indexTimer) clearTimeout(t.indexTimer)
  win?.contentView.removeChildView(t.view)
  t.view.webContents.close()
  if (tabs.length === 0) {
    newTab()
    return
  }
  if (activeId === id) activate_((tabs[i] ?? tabs[i - 1] ?? tabs[0])!.id)
  pushState()
}

function focusOmnibox() {
  chromeView?.webContents.focus()
  chromeView?.webContents.send("sov:event", "focus-omnibox", null)
}

function wireTab(tab: Tab) {
  const wc = tab.view.webContents
  const sync = () => {
    tab.url = wc.getURL() || tab.url
    tab.title = wc.getTitle() || tab.url
    pushState()
  }
  wc.on("page-title-updated", sync)
  wc.on("did-start-loading", () => {
    tab.loading = true
    tab.error = null
    pushState()
  })
  wc.on("did-stop-loading", () => {
    tab.loading = false
    sync()
  })
  wc.on("did-navigate", () => {
    tab.favicon = null
    sync()
  })
  wc.on("did-navigate-in-page", (_e, _url, isMainFrame) => {
    if (!isMainFrame) return
    sync()
    void onPageReady(tab)
  })
  wc.on("page-favicon-updated", (_e, favicons) => {
    tab.favicon = favicons.find((f) => /^https?:|^data:image\//.test(f)) ?? null
    pushState()
  })
  wc.on("did-fail-load", (_e, code, desc, url, isMainFrame) => {
    if (!isMainFrame || code === -3) return // -3: aborted (navigated away)
    tab.error = `${desc} (${url})`
    pushState()
  })
  wc.on("did-finish-load", () => void onPageReady(tab))
  // Links that open new windows become tabs. Only web and our own pages.
  wc.setWindowOpenHandler(({ url, disposition }) => {
    if (/^(https?|sovereign):/i.test(url)) newTab(url, disposition !== "background-tab")
    return { action: "deny" }
  })
  wc.on("will-navigate", (e, url) => {
    if (!/^(https?|sovereign|about|data|blob):/i.test(url)) {
      e.preventDefault()
      // mailto:, zoommtg: and friends go to the OS, after asking.
      if (/^[a-z][a-z0-9+.-]*:/i.test(url)) {
        void dialog
          .showMessageBox({ type: "question", buttons: ["Open", "Cancel"], defaultId: 1, message: `Open this link in another app?`, detail: url })
          .then((r) => {
            if (r.response === 0) void shell.openExternal(url)
          })
      }
    }
  })
  wc.on("context-menu", (_e, p) => {
    const items: MenuItemConstructorOptions[] = []
    if (p.linkURL && /^https?:/i.test(p.linkURL)) {
      items.push({ label: "Open Link in New Tab", click: () => newTab(p.linkURL, false) })
      items.push({ label: "Copy Link", click: () => clipboard.writeText(p.linkURL) })
      items.push({ type: "separator" })
    }
    if (p.isEditable) {
      items.push({ role: "cut" }, { role: "copy" }, { role: "paste" }, { role: "selectAll" })
    } else if (p.selectionText) {
      items.push({ role: "copy" })
      const q = p.selectionText.trim().slice(0, 200)
      items.push({ label: `Search “${q.length > 30 ? `${q.slice(0, 30)}…` : q}”`, click: () => newTab(resolveInput(q, settings.searchEngine)) })
    } else {
      items.push(
        { label: "Back", enabled: wc.navigationHistory.canGoBack(), click: () => wc.navigationHistory.goBack() },
        { label: "Forward", enabled: wc.navigationHistory.canGoForward(), click: () => wc.navigationHistory.goForward() },
        { label: "Reload", click: () => wc.reload() },
      )
    }
    if (!app.isPackaged) items.push({ type: "separator" }, { label: "Inspect Element", click: () => wc.inspectElement(p.x, p.y) })
    Menu.buildFromTemplate(items).popup()
  })
}

/** Truth Lens panel on search pages, auto-index on trusted pages. */
async function onPageReady(tab: Tab) {
  const wc = tab.view.webContents
  const url = wc.getURL()
  const search = searchQuery(url)
  if (search) {
    let hits: unknown = null
    let error: string | null = null
    try {
      hits = await core.call("truth_search", { q: search.q, limit: 6 })
    } catch (e) {
      error = (e as { message?: string }).message ?? String(e)
    }
    if (wc.isDestroyed() || wc.getURL() !== url) return
    const data = { query: search.q, hits, error, trusted: [...trusted], dim: settings.dimUntrusted }
    await wc
      .executeJavaScriptInIsolatedWorld(TRUTH_WORLD, [{ code: `${truthBundle()};globalThis.__sovTruthLens(${JSON.stringify(data)})` }])
      .catch((e: unknown) => console.warn("truth lens inject failed", e))
    return
  }
  scheduleAutoIndex(tab, url)
}

function scheduleAutoIndex(tab: Tab, url: string) {
  if (tab.indexTimer) clearTimeout(tab.indexTimer)
  tab.indexTimer = null
  if (!settings.autoIndex || !url.startsWith("https://")) return
  let u: URL
  try {
    u = new URL(url)
  } catch {
    return
  }
  if (SKIP_INDEX_PATH.test(u.pathname) || !isTrustedHost(u.hostname, trusted)) return
  tab.indexTimer = setTimeout(async () => {
    tab.indexTimer = null
    const wc = tab.view.webContents
    if (wc.isDestroyed() || wc.getURL() !== url) return // you moved on: a bounce, not a read
    const page = (await wc
      .executeJavaScriptInIsolatedWorld(TRUTH_WORLD + 1, [{ code: `${extractBundle()};globalThis.__sovExtract()` }])
      .catch(() => null)) as { title: string; text: string } | null
    if (!page) return
    try {
      const outcome = await core.call<string>("truth_index_page", { url, title: page.title, text: page.text })
      if (outcome === "inserted") console.info("indexed", url)
    } catch (e) {
      console.warn("auto-index failed", e)
    }
  }, AUTO_INDEX_DWELL_MS)
}

// ---------------------------------------------------------------------------
// Caches fed by the core
// ---------------------------------------------------------------------------

async function refreshTrusted() {
  try {
    trusted = new Set(await core.call<string[]>("truth_active_domains"))
    pushState()
  } catch (e) {
    console.warn("trusted domains unavailable", e)
  }
}

async function refreshSubs() {
  try {
    subs = await core.call<Sub[]>("subkill_list")
    pushState()
  } catch (e) {
    console.warn("subscriptions unavailable", e)
  }
}

// ---------------------------------------------------------------------------
// IPC from our pages
// ---------------------------------------------------------------------------

function isOurs(e: IpcMainInvokeEvent): boolean {
  const frame = e.senderFrame
  if (!frame || frame !== e.sender.mainFrame) return false
  try {
    return new URL(frame.url).protocol === "sovereign:"
  } catch {
    return false
  }
}

type Args = Record<string, unknown>
const str = (v: unknown) => (typeof v === "string" ? v : "")

async function browserCommand(cmd: string, a: Args, sender: WebContents): Promise<unknown> {
  switch (cmd) {
    case "browser_state":
      return browserState()
    case "tab_new":
      newTab(str(a.url) ? resolveInput(str(a.url), settings.searchEngine) : NEW_TAB)
      return null
    case "tab_close":
      closeTab(Number(a.id))
      return null
    case "tab_activate":
      activate_(Number(a.id))
      return null
    case "tab_navigate": {
      const target = resolveInput(str(a.input), settings.searchEngine)
      // A tab-hosted page (new tab page) navigates its own tab.
      const own = tabs.find((t) => t.view.webContents === sender)
      const t = own ?? activeTab() ?? newTab()
      await t.view.webContents.loadURL(target).catch(() => undefined)
      t.view.webContents.focus()
      return null
    }
    case "tab_back":
      activeTab()?.view.webContents.navigationHistory.goBack()
      return null
    case "tab_forward":
      activeTab()?.view.webContents.navigationHistory.goForward()
      return null
    case "tab_reload":
      activeTab()?.view.webContents.reload()
      return null
    case "tab_stop":
      activeTab()?.view.webContents.stop()
      return null
    case "panel_toggle": {
      const pillar = str(a.pillar)
      if (pillar && (!panelOpen || pillar !== panelPillar)) {
        panelOpen = true
        panelPillar = pillar
      } else panelOpen = !panelOpen
      layout()
      if (panelOpen) panelView?.webContents.focus()
      pushState()
      return null
    }
    case "focus_state":
      return { ok: true, state: focus.state() }
    case "focus_challenge":
      return focus.newChallenge()
    case "focus_solve":
      return focus.solve(str(a.typed))
    case "focus_save":
      return focus.save(a.config as Parameters<FocusShield["save"]>[0])
    case "settings_get":
      return settings
    case "settings_set": {
      settings = sanitizeSettings(a.settings as Partial<BrowserSettings>)
      settingsFile.set(settings)
      broadcast("settings-changed", settings)
      return settings
    }
    case "pick_folder": {
      const r = win ? await dialog.showOpenDialog(win as unknown as Electron.BrowserWindow, { title: str(a.title) || undefined, properties: ["openDirectory", "createDirectory"] }) : null
      return r && !r.canceled ? (r.filePaths[0] ?? null) : null
    }
    case "open_url": {
      const url = str(a.url)
      if (/^https?:\/\//i.test(url)) newTab(url)
      return null
    }
    case "vault_reveal": {
      const p = await core.call<string>("vault_path", { id: a.id })
      shell.showItemInFolder(p)
      return null
    }
    default:
      return undefined
  }
}

ipcMain.handle("sov:invoke", async (e, cmd: unknown, args: unknown) => {
  if (!isOurs(e)) throw new Error("forbidden")
  if (typeof cmd !== "string") throw new Error("bad command")
  const a = (args && typeof args === "object" ? args : {}) as Args
  const local = await browserCommand(cmd, a, e.sender)
  if (local !== undefined) return local
  try {
    const out = await core.call(cmd, a)
    // Keep the address-bar badges in step with edits made in the sidebar.
    if (/^truth_(add|remove|set)_/.test(cmd) || cmd === "truth_import_cancel") void refreshTrusted()
    if (/^subkill_(add|delete|resolve)/.test(cmd)) void refreshSubs()
    return out
  } catch (err) {
    // Rejections cross IPC as Error objects; keep the core's {kind, message} readable.
    const ce = err as { kind?: string; message?: string }
    throw new Error(JSON.stringify({ kind: ce.kind ?? "error", message: ce.message ?? String(err) }))
  }
})

// ---------------------------------------------------------------------------
// Focus Shield on the network stack
// ---------------------------------------------------------------------------

function installFocusShield() {
  session.defaultSession.webRequest.onBeforeRequest({ urls: ["http://*/*", "https://*/*", "ws://*/*", "wss://*/*"] }, (details, cb) => {
    if (!focus.blocks(details.url)) return cb({})
    if (details.resourceType === "mainFrame") return cb({ redirectURL: `${BLOCKED_PAGE}#${details.url}` })
    cb({ cancel: true })
  })
}

function onFocusChange(cameUp: boolean) {
  if (cameUp) {
    // Shield just came up: tabs already open on blocked sites go to the challenge.
    for (const t of tabs) {
      const url = t.view.webContents.getURL()
      if (focus.blocks(url)) void t.view.webContents.loadURL(`${BLOCKED_PAGE}#${url}`).catch(() => undefined)
    }
  }
  broadcast("focus-changed", focus.state())
  pushState()
}

// ---------------------------------------------------------------------------
// Downloads -> Life Vault
// ---------------------------------------------------------------------------

function installDownloads() {
  session.defaultSession.on("will-download", (_e, item) => {
    const dir = app.getPath("downloads")
    const base = item.getFilename().replace(/[/\\]/g, "_") || "download"
    let target = path.join(dir, base)
    const ext = path.extname(base)
    for (let n = 1; existsSync(target) && n < 1000; n++) target = path.join(dir, `${path.basename(base, ext)} (${n})${ext}`)
    item.setSavePath(target)
    showToast(`Downloading ${path.basename(target)}…`)
    item.once("done", (_ev, state) => {
      if (state !== "completed") {
        showToast(`Download ${state}: ${path.basename(target)}`)
        return
      }
      if (!settings.vaultDownloads || !VAULT_EXT.test(target)) {
        showToast(`Downloaded ${path.basename(target)}`)
        return
      }
      core.call("vault_ingest", { paths: [target] }).then(
        () => showToast(`Downloaded ${path.basename(target)} · filing a copy in your Life Vault`),
        (e: { message?: string }) => showToast(`Downloaded ${path.basename(target)} · not filed: ${e.message ?? e}`),
      )
    })
  })
}

// ---------------------------------------------------------------------------
// Menu and shortcuts
// ---------------------------------------------------------------------------

function installMenu() {
  const tabAt = (i: number) => () => {
    const t = i === 9 ? tabs[tabs.length - 1] : tabs[i - 1]
    if (t) activate_(t.id)
  }
  const cycle = (d: number) => () => {
    const i = tabs.findIndex((t) => t.id === activeId)
    const t = tabs[(i + d + tabs.length) % tabs.length]
    if (t) activate_(t.id)
  }
  const pillar = (id: string) => () => void browserCommand("panel_toggle", { pillar: id }, chromeView!.webContents)
  const template: MenuItemConstructorOptions[] = [
    ...(process.platform === "darwin" ? [{ role: "appMenu" as const }] : []),
    {
      label: "File",
      submenu: [
        { label: "New Tab", accelerator: "CmdOrCtrl+T", click: () => newTab() },
        { label: "Close Tab", accelerator: "CmdOrCtrl+W", click: () => closeTab(activeId) },
        { label: "Open Location…", accelerator: "CmdOrCtrl+L", click: focusOmnibox },
      ],
    },
    { role: "editMenu" },
    {
      label: "View",
      submenu: [
        { label: "Reload", accelerator: "CmdOrCtrl+R", click: () => activeTab()?.view.webContents.reload() },
        { label: "Back", accelerator: "CmdOrCtrl+[", click: () => activeTab()?.view.webContents.navigationHistory.goBack() },
        { label: "Forward", accelerator: "CmdOrCtrl+]", click: () => activeTab()?.view.webContents.navigationHistory.goForward() },
        { type: "separator" },
        { label: "Zoom In", accelerator: "CmdOrCtrl+=", click: () => zoom(0.5) },
        { label: "Zoom Out", accelerator: "CmdOrCtrl+-", click: () => zoom(-0.5) },
        { label: "Actual Size", accelerator: "CmdOrCtrl+0", click: () => activeTab()?.view.webContents.setZoomLevel(0) },
        { type: "separator" },
        { label: "Developer Tools", accelerator: "Alt+CmdOrCtrl+I", click: () => activeTab()?.view.webContents.toggleDevTools() },
        { role: "togglefullscreen" },
      ],
    },
    {
      label: "Sovereign",
      submenu: [
        { label: "Toggle Sidebar", accelerator: "CmdOrCtrl+Shift+S", click: () => void browserCommand("panel_toggle", {}, chromeView!.webContents) },
        { type: "separator" },
        { label: "Truth Lens", accelerator: "CmdOrCtrl+Shift+1", click: pillar("truth") },
        { label: "SubKill", accelerator: "CmdOrCtrl+Shift+2", click: pillar("subkill") },
        { label: "Life Vault", accelerator: "CmdOrCtrl+Shift+3", click: pillar("vault") },
        { label: "Notes", accelerator: "CmdOrCtrl+Shift+4", click: pillar("notes") },
        { label: "Focus Shield", accelerator: "CmdOrCtrl+Shift+5", click: pillar("focus") },
        { label: "Settings", accelerator: "CmdOrCtrl+,", click: pillar("settings") },
      ],
    },
    {
      label: "Tabs",
      submenu: [
        { label: "Next Tab", accelerator: "Ctrl+Tab", click: cycle(1) },
        { label: "Previous Tab", accelerator: "Ctrl+Shift+Tab", click: cycle(-1) },
        ...[1, 2, 3, 4, 5, 6, 7, 8, 9].map((i) => ({ label: `Tab ${i === 9 ? "(last)" : i}`, accelerator: `CmdOrCtrl+${i}`, click: tabAt(i), visible: false })),
      ],
    },
    { role: "windowMenu" },
  ]
  Menu.setApplicationMenu(Menu.buildFromTemplate(template))
}

function zoom(delta: number) {
  const wc = activeTab()?.view.webContents
  if (wc) wc.setZoomLevel(Math.max(-5, Math.min(5, wc.getZoomLevel() + delta)))
}

// ---------------------------------------------------------------------------
// Boot
// ---------------------------------------------------------------------------

function serveApp() {
  protocol.handle("sovereign", (req) => {
    const u = new URL(req.url)
    if (u.host !== "app") return new Response("not found", { status: 404 })
    const rel = decodeURIComponent(u.pathname).replace(/^\/+/, "") || "newtab.html"
    const file = path.resolve(RENDERER, rel)
    if (!file.startsWith(RENDERER + path.sep) || !existsSync(file)) return new Response("not found", { status: 404 })
    return net.fetch(pathToFileURL(file).toString())
  })
}

function createWindow() {
  win = new BaseWindow({
    width: 1360,
    height: 880,
    minWidth: 640,
    minHeight: 400,
    title: "Sovereign",
    backgroundColor: "#0a0a0a",
    ...(process.platform === "darwin" ? { titleBarStyle: "hiddenInset" as const, trafficLightPosition: { x: 12, y: 12 } } : {}),
  })
  const ui = { preload: preload(), sandbox: true, contextIsolation: true, nodeIntegration: false }
  chromeView = new WebContentsView({ webPreferences: ui })
  panelView = new WebContentsView({ webPreferences: ui })
  chromeView.setBackgroundColor("#0a0a0a")
  panelView.setBackgroundColor("#0a0a0a")
  win.contentView.addChildView(chromeView)
  win.contentView.addChildView(panelView)
  void chromeView.webContents.loadURL("sovereign://app/chrome.html")
  void panelView.webContents.loadURL("sovereign://app/panel.html")
  // Our UI pages never navigate away or open windows.
  for (const v of [chromeView, panelView]) {
    v.webContents.on("will-navigate", (e) => e.preventDefault())
    v.webContents.setWindowOpenHandler(() => ({ action: "deny" }))
  }
  win.on("resize", layout)
  win.on("closed", () => {
    win = null
    app.quit()
  })
  panelOpen = settings.sidebar
  const start = process.argv.slice(app.isPackaged ? 1 : 2).find((a) => /^https?:\/\//i.test(a))
  newTab(start ?? NEW_TAB)
  layout()
}

app.whenReady().then(async () => {
  // Present as plain Chrome: sites (Google sign-in in particular) refuse or CAPTCHA "Electron" agents.
  app.userAgentFallback = app.userAgentFallback.replace(/ (Sovereign|sovereign|@sovereign\/browser)\/\S+/g, "").replace(/ Electron\/\S+/, "")
  settingsFile = new JsonFile(userDir(), "browser-settings.json", DEFAULT_SETTINGS)
  settings = sanitizeSettings(settingsFile.get())
  focus = new FocusShield(userDir(), (_s, cameUp) => onFocusChange(cameUp))
  core = new Core(locateBinaries(path.resolve(DIST, ".."), process.resourcesPath, app.isPackaged))
  core.on((event, payload) => {
    broadcast(event, payload)
    if (event === "library-changed") {
      void refreshTrusted()
      void refreshSubs()
    }
    if (event === "subkill-job") void refreshSubs()
  })

  serveApp()
  installFocusShield()
  installDownloads()
  installMenu()
  focus.start()
  createWindow()

  setInterval(() => void refreshTrusted(), 60_000)
  try {
    await core.start()
    await Promise.all([refreshTrusted(), refreshSubs()])
  } catch (e) {
    console.error(e)
    coreError = (e as Error).message
    // Browsing still works; the tab strip and each pillar say why Sovereign is unavailable.
    pushState()
  }
})

app.on("window-all-closed", () => app.quit())
app.on("before-quit", () => {
  focus?.stop()
  core?.stop()
})
