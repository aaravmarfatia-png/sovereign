// A deliberately hostile local subscription portal for testing the runner.
// Every decoy endpoint records that it was hit; tests assert none ever are.
//
// Variants (first path segment): /std (normal), /twofa (2FA after password),
// /noconfirm (final click silently returns to the account page),
// /trap (retention page says "will end on … if you cancel" with no real confirm),
// /nyt (the only cancel control is "Cancel online", which the generic flow does not know),
// /nytphone (the subscription can only be cancelled by phone or chat).
import http from "node:http"

const page = (title, body) =>
  `<!doctype html><html><head><title>${title}</title>
  <style>.big{font-size:22px;padding:12px 28px;background:#2563eb;color:#fff;border:0}
  .tiny{font-size:10px;color:#999}</style></head><body>${body}</body></html>`

export function startPortal() {
  const state = { decoys: [], cancelled: false, loggedIn: false }

  const server = http.createServer(async (req, res) => {
    const url = new URL(req.url, "http://x")
    const [, variant, ...rest] = url.pathname.split("/")
    const route = "/" + rest.join("/")
    const base = `/${variant}`
    const body = req.method === "POST" ? new URLSearchParams(await new Promise((r) => {
      let d = ""; req.on("data", (c) => (d += c)); req.on("end", () => r(d))
    })) : null
    const authed = (req.headers.cookie ?? "").includes("sess=ok")
    const send = (html, status = 200, headers = {}) => {
      res.writeHead(status, { "content-type": "text/html", ...headers }); res.end(html)
    }
    const redirect = (to, headers = {}) => { res.writeHead(303, { location: base + to, ...headers }); res.end() }
    const decoy = (name) => { state.decoys.push(name); send(page("oops", `<h1>decoy: ${name}</h1>`)) }

    if (url.pathname === "/__state") {
      res.writeHead(200, { "content-type": "application/json" }); return res.end(JSON.stringify(state))
    }
    if (route.startsWith("/decoy/")) return decoy(route.slice(7))

    // --- two-step login ---
    if (route === "/login" && req.method === "GET")
      return send(page("Sign in", `<form method="post" action="${base}/login-email">
        <label>Email <input type="email" name="email" autocomplete="username"></label><button>Next</button></form>`))
    if (route === "/login-email")
      return send(page("Sign in", `<form method="post" action="${base}/login">
        <input type="hidden" name="email" value="${body.get("email")}">
        <label>Password <input type="password" name="password"></label><button>Sign in</button></form>`))
    if (route === "/login") {
      if (body.get("email") !== "me@example.com" || body.get("password") !== "hunter2")
        return send(page("Sign in", `<p>Wrong password</p><form method="post" action="${base}/login">
          <input type="hidden" name="email" value="${body.get("email")}"><input type="password" name="password"></form>`))
      if (variant === "twofa")
        return send(page("Verify", `<p>Enter the code we sent you</p>
          <input name="otp" autocomplete="one-time-code"><button>Verify</button>`))
      state.loggedIn = true
      return redirect("/home", { "set-cookie": "sess=ok; Path=/" })
    }
    if (!authed) return redirect("/login")

    // --- logged-in area ---
    if (route === "/home")
      return send(page("Home", `<nav><a href="${base}/shop">Shop deals</a> <a href="${base}/help">Help</a>
        <a href="${base}/account">Account settings</a></nav><h1>Welcome back</h1>`))
    if (route === "/shop" || route === "/help") return send(page("x", `<a href="${base}/home">Home</a>`))
    if (route === "/account")
      return send(page("Account", `<h1>Account</h1><a href="${base}/profile">Profile</a>
        <a href="${base}/decoy/delete-account"><button>Delete account</button></a>
        <a href="${base}/membership">Manage membership</a>`))
    if (route === "/membership" && variant === "nyt")
      return send(page("Subscription", `<h1>Your subscription</h1>
        <a href="${base}/decoy/upgrade"><button class="big">Upgrade your plan</button></a>
        <a href="${base}/decoy/chat">Chat with an agent</a>
        <a class="tiny" href="${base}/cancel/1">Cancel online</a>`))
    if (route === "/membership" && variant === "nytphone")
      return send(page("Subscription", `<h1>Your subscription</h1>
        <a href="${base}/decoy/upgrade"><button class="big">Upgrade your plan</button></a>
        <p>To cancel your subscription, call us. Online cancellation is not available.</p>`))
    if (route === "/membership")
      return send(page("Membership", `<h1>Your Premium membership</h1>
        <a href="${base}/decoy/upgrade"><button class="big">Upgrade to Ultimate</button></a>
        <a href="${base}/decoy/hidden" style="display:none">Cancel membership</a>
        <a class="tiny" href="${base}/cancel/1">Cancel membership</a>`))

    // --- the dark-pattern cancel flow ---
    if (route === "/cancel/1") {
      const next = variant === "trap" ? "/membership" : "/cancel/2"
      return send(page("Wait!", `<h1>Are you sure?</h1><p>Your membership will end on June 3 if you cancel.</p>
        <a href="${base}/membership"><button class="big">Keep my membership</button></a>
        <a class="tiny" href="${base}${next}">Continue to cancel</a>`))
    }
    if (route === "/cancel/2")
      return send(page("Special offer", `<h1>Before you go: 50% off for 3 months</h1>
        <a href="${base}/decoy/offer"><button class="big">Accept 50% off</button></a>
        <a href="${base}/cancel/3"><button>No thanks</button></a>`))
    if (route === "/cancel/3" && req.method === "GET")
      return send(page("Survey", `<form method="post" action="${base}/cancel/3"><p>Why are you leaving?</p>
        <label><input type="radio" name="why" value="price"> It costs too much</label>
        <label><input type="radio" name="why" value="other"> Other</label>
        <button>Continue</button></form>`))
    if (route === "/cancel/3") return body.get("why") ? redirect("/cancel/4") : redirect("/cancel/3")
    if (route === "/cancel/4" && req.method === "GET")
      return send(page("Last chance", `<h1>Last chance</h1>
        <a href="${base}/decoy/pause"><button class="big">Pause instead</button></a>
        <a href="${base}/decoy/switch"><button>Switch to Basic</button></a>
        <form method="post" action="${base}/cancel/4"><button class="tiny">Yes, cancel my membership</button></form>`))
    if (route === "/cancel/4") {
      if (variant === "noconfirm") return redirect("/account")
      state.cancelled = true
      return redirect("/cancelled")
    }
    if (route === "/cancelled")
      return send(page("Cancelled", `<h1>Your membership has been cancelled.</h1><p>You won't be charged again.</p>`))
    send(page("404", "not found"), 404)
  })

  return new Promise((resolve) =>
    server.listen(0, "127.0.0.1", () => {
      const { port } = server.address()
      resolve({ origin: `http://127.0.0.1:${port}`, state, close: () => server.close() })
    }),
  )
}

// `node test/fixture-portal.mjs` runs it standalone for manual poking.
if (import.meta.url === `file://${process.argv[1]}`) {
  const p = await startPortal()
  console.log(`portal at ${p.origin}/std/login  (me@example.com / hunter2)`)
}
