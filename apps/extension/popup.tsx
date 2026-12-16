import { useCallback, useEffect, useState } from "react"

import { ungrantedDomains } from "~lib/autoindex"
import { DEFAULT_SETTINGS, originFor, type Settings } from "~lib/protocol"
import { focusCall, type FocusState } from "~lib/focusShield"
import { describeError, rpc } from "~lib/rpc"

type Status = { kind: "checking" } | { kind: "ok"; version: string } | { kind: "error"; message: string }

async function grabActivePage() {
  const [tab] = await chrome.tabs.query({ active: true, currentWindow: true })
  if (!tab?.id) throw new Error("no active tab")
  const [res] = await chrome.scripting.executeScript({
    target: { tabId: tab.id },
    func: () => ({ url: location.href, title: document.title, text: document.body?.innerText ?? "" }),
  })
  if (!res?.result) throw new Error("could not read page")
  return res.result
}

export default function Popup() {
  const [status, setStatus] = useState<Status>({ kind: "checking" })
  const [settings, setSettings] = useState<Settings>(DEFAULT_SETTINGS)
  const [missing, setMissing] = useState<string[]>([])
  const [autoCount, setAutoCount] = useState(0)
  const [trustDomain, setTrustDomain] = useState(false)
  const [msg, setMsg] = useState("")
  const [focus, setFocus] = useState<FocusState | null>(null)

  const refreshMissing = useCallback(async () => {
    try {
      setMissing(await ungrantedDomains(await rpc("domains")))
    } catch {
      setMissing([])
    }
  }, [])

  useEffect(() => {
    rpc("ping")
      .then((r) => setStatus({ kind: "ok", version: r.version }))
      .catch((e) => setStatus({ kind: "error", message: describeError(e).message }))
    void (chrome.storage.sync.get(DEFAULT_SETTINGS) as Promise<Settings>).then(setSettings)
    void chrome.storage.session.get("autoIndexed").then((r) => setAutoCount((r.autoIndexed as number) ?? 0))
    void refreshMissing()
    void focusCall({ op: "state" }).then((r) => r.ok && setFocus(r.state))
  }, [refreshMissing])

  const save = (patch: Partial<Settings>) => {
    setSettings((s) => ({ ...s, ...patch }))
    void chrome.storage.sync.set(patch)
  }

  // permissions.request must run directly in the click handler (user gesture).
  const grantAndEnable = async () => {
    try {
      const granted = missing.length === 0 || (await chrome.permissions.request({ origins: missing.map(originFor) }))
      if (granted) save({ autoIndex: true })
      else setMsg("permission declined; auto-index stays off")
      await refreshMissing()
    } catch (e) {
      setMsg(describeError(e).message)
    }
  }

  const indexPage = async () => {
    setMsg("indexing…")
    try {
      const page = await grabActivePage()
      setMsg(await rpc("index", { ...page, trust_domain: trustDomain }))
    } catch (e) {
      setMsg(describeError(e).message)
    }
  }

  const connected = status.kind === "ok"

  return (
    <div style={{ width: 300, padding: 10, font: "12px/1.5 ui-monospace, Menlo, monospace" }}>
      <div style={{ fontWeight: 700, marginBottom: 6 }}>Sovereign</div>
      <div style={{ color: status.kind === "error" ? "#b91c1c" : "#15803d" }}>
        {status.kind === "checking" && "checking…"}
        {status.kind === "ok" && `● connected (host v${status.version})`}
        {status.kind === "error" && `● ${status.message}`}
      </div>
      <hr />
      <label style={{ display: "block" }}>
        <input type="checkbox" checked={settings.dimUntrusted} onChange={(e) => save({ dimUntrusted: e.target.checked })} />{" "}
        Dim untrusted search results
      </label>
      <hr />
      <label style={{ display: "block" }}>
        <input
          type="checkbox"
          disabled={!connected}
          checked={settings.autoIndex}
          onChange={(e) => (e.target.checked ? void grantAndEnable() : save({ autoIndex: false }))}
        />{" "}
        Auto-index pages I read on trusted sites
      </label>
      {settings.autoIndex && (
        <div style={{ color: "#6b7280" }}>
          {autoCount} indexed this session
          {missing.length > 0 && (
            <>
              {" · "}
              <button onClick={grantAndEnable}>grant {missing.length} new domain(s)</button>
            </>
          )}
        </div>
      )}
      <hr />
      <button onClick={indexPage} disabled={!connected} autoFocus>
        Index this page
      </button>
      <label style={{ display: "block" }}>
        <input type="checkbox" checked={trustDomain} onChange={(e) => setTrustDomain(e.target.checked)} /> Trust
        domain if new
      </label>
      {msg && <div>{msg}</div>}
      <hr />
      <div>
        Focus Shield:{" "}
        {!focus ? "…" : focus.active ? <b style={{ color: "#15803d" }}>up</b> : focus.bypassUntil ? `unlocked until ${new Date(focus.bypassUntil).toLocaleTimeString()}` : focus.config.enabled ? "outside focus hours" : "off"}
        {" · "}
        <button onClick={() => void chrome.runtime.openOptionsPage()}>settings</button>
      </div>
    </div>
  )
}
