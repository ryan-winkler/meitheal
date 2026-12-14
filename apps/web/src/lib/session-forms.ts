import { signInPath } from "./sign-in-path"

export function bindSessionForms(signal: AbortSignal) {
  const automatic = document.querySelector<HTMLInputElement>("input[name=automatic]")
  if (automatic) window.addEventListener("pageshow", () => { automatic.checked = false }, { signal })
  const hint = document.getElementById("duration-hint")
  const select = document.querySelector<HTMLSelectElement>("select[name=duration]")
  if (hint && select) {
    const standard = hint.textContent
    const explain = () => {
      hint.textContent = select.value === "unlimited"
        ? "No automatic sign-out. Use only on a private device. Clearing or losing browser cookies ends access."
        : standard
    }
    explain()
    select.addEventListener("change", explain, { signal })
  }
  for (const form of document.querySelectorAll<HTMLFormElement>("form[data-session-form]")) {
    form.addEventListener("submit", async event => {
      event.preventDefault()
      const message = form.querySelector<HTMLElement>("[role=status]")!
      const button = event.submitter as HTMLButtonElement | null
      const action = button?.value || form.dataset.sessionForm
      if (form.getAttribute("aria-busy") === "true") return
      form.setAttribute("aria-busy", "true")
      const fields = Object.fromEntries(new FormData(form))
      if (automatic) automatic.checked = false
      if (action === "ha" || action === "oidc" || action === "provider-duration") delete fields.password
      if (button) button.disabled = true
      message.textContent = "Please wait…"
      try {
        const response = await fetch("/api/auth/session", {
          method: "POST", signal, cache: "no-store",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ action, ...fields }),
        })
        const result = await response.json()
        if (!response.ok) {
          message.textContent = result.detail ?? "Check your details and try again."
          return
        }
        if (result.authorize) {
          location.assign(result.authorize)
          return
        }
        if (result.cancelled) {
          location.replace("/settings#sign-in")
          return
        }
        if (result.code) {
          form.reset()
          if (action === "confirm-manage") {
            for (const control of form.querySelectorAll("button")) control.hidden = true
          }
          message.textContent = "Share this code privately within 15 minutes. " + result.code
          return
        }
        if (action === "confirm-manage") {
          location.replace("/settings#people")
          return
        }
        if (result.signedOut || action === "confirm-enroll" || action === "login" || action === "redeem" || action === "duration") {
          try { localStorage.setItem("meitheal:browser-change", crypto.randomUUID()) } catch { /* A session check also runs on focus. */ }
          if (action === "duration") location.reload()
          else if (result.signedOut) location.replace("/sign-in")
          else {
            const [, area, key] = signInPath(result.destination).split("/")
            if (!key) location.replace("/boards")
            else if (area === "tickets") location.replace("/tickets/" + encodeURIComponent(key))
            else location.replace("/boards/" + encodeURIComponent(key))
          }
          return
        }
        if (action === "assignee") {
          const previous = form.querySelector<HTMLInputElement>("input[name=previous]")!
          previous.value = String(fields.assignee)
          message.textContent = fields.assignee ? "Assignee linked." : "Assignee link removed."
          return
        }
        if (action === "disable" || action === "enable") location.reload()
        else message.textContent = "Other browsers have been signed out."
      } catch {
        message.textContent = "Could not confirm the change. Check your connection and try again."
      } finally {
        form.removeAttribute("aria-busy")
        if (button) button.disabled = false
        for (const input of form.querySelectorAll<HTMLInputElement>("input[type=password]")) input.value = ""
      }
    }, { signal })
  }
}
