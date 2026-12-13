// The public tab ID binds requests to the page that issued them. Only the HttpOnly cookie grants access.
;(() => {
  const root = document.documentElement
  const proof = root.dataset.browserSession
  const lifetime = new AbortController()
  const { signal } = lifetime
  const send = window.fetch.bind(window)
  const leave = () => {
    if (signal.aborted) return
    root.hidden = true
    lifetime.abort()
    location.replace("/sign-in")
  }
  window.fetch = async (input, init) => {
    const url = new URL(input instanceof Request ? input.url : input, location.href)
    if (url.origin !== location.origin || !url.pathname.startsWith("/api/")) return send(input, init)
    const headers = new Headers(init?.headers ?? (input instanceof Request ? input.headers : undefined))
    headers.set("x-meitheal-browser", proof)
    const response = await send(input, { ...init, headers })
    if (response.status === 401 && (url.pathname !== "/api/auth/session" || init?.method !== "POST")) leave()
    return response
  }
  let revision = 0
  let shield
  const hide = () => {
    revision++
    if (shield || !document.body || signal.aborted) return
    shield = document.createElement("dialog")
    shield.style.cssText = "width:100vw;height:100dvh;max-width:none;max-height:none;inset:0;background:var(--bg-primary);color:var(--text-primary);padding:2rem"
    shield.textContent = "Checking this session… "
    shield.addEventListener("cancel", event => event.preventDefault(), { signal })
    document.body.append(shield)
    shield.showModal()
  }
  const verify = async () => {
    if (document.hidden || signal.aborted) return
    const check = ++revision
    try {
      const result = await window.fetch("/api/auth/session", { signal: AbortSignal.any([signal, AbortSignal.timeout(10000)]), cache: "no-store" })
      if (result.ok && !signal.aborted && !document.hidden && revision === check) {
        shield?.close()
        shield?.remove()
        shield = null
        return
      }
    } catch { /* Do not reveal a hidden page offline. */ }
    if (shield && !signal.aborted && revision === check) {
      const retry = document.createElement("button")
      retry.textContent = "Try again"
      retry.className = "btn-primary"
      retry.addEventListener("click", verify, { signal })
      shield.replaceChildren("Reconnect to verify your account. ", retry)
      retry.focus()
    }
  }
  window.addEventListener("storage", event => {
    if (event.key === "meitheal:browser-change") leave()
  }, { signal })
  window.addEventListener("pagehide", hide, { signal })
  window.addEventListener("pageshow", event => { if (event.persisted) void verify() }, { signal })
  document.addEventListener("visibilitychange", () => document.hidden ? hide() : void verify(), { signal })
  const interval = setInterval(verify, 60_000)
  signal.addEventListener("abort", () => clearInterval(interval), { once: true })
  // The server owns expiry. Device clocks can differ by days, and browsers cap long timers.
  const remaining = Number(root.dataset.browserRemaining)
  if (Number.isFinite(remaining)) {
    const deadline = performance.now() + remaining
    let timer
    const check = () => {
      const delay = deadline - performance.now()
      if (delay > 0) timer = setTimeout(check, Math.min(delay, 24 * 60 * 60 * 1000))
      else {
        hide()
        void verify()
      }
    }
    signal.addEventListener("abort", () => clearTimeout(timer), { once: true })
    if (document.body) check()
    else document.addEventListener("DOMContentLoaded", check, { once: true, signal })
  }
})()
