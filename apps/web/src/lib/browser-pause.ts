import { workspaceStorageKey } from "./workspace-preferences"

const prefix = "meitheal:browser-pause:"
const durations = [0.5, 1, 7, 30, 90, 365]

// This only pauses the current workspace in this browser. It never changes access.
export function bindBrowserPause(signal: AbortSignal): void {
  const dialog = document.querySelector<HTMLDialogElement>("#browser-pause")
  const key = workspaceStorageKey(prefix)
  if (!dialog || !key || signal.aborted || dialog.dataset.bound) return
  dialog.dataset.bound = "true"
  const select = document.querySelector<HTMLSelectElement>("#browser-pause-duration")
  const status = document.getElementById("browser-pause-status")
  let timer: number | undefined
  let days = 0
  let deadline = 0

  function sync() {
    window.clearTimeout(timer)
    if (!dialog || !key || workspaceStorageKey(prefix) !== key) return
    let value
    try {
      value = JSON.parse(localStorage.getItem(key) ?? "null")
    } catch { /* Missing or unusable storage defaults to unlimited. */ }
    const previous = deadline
    days = durations.includes(value?.days) && Number.isSafeInteger(value.deadline) ? value.days : 0
    deadline = days ? value.deadline : 0
    if (select && status && (previous !== deadline || !status.textContent)) {
      select.value = days ? String(days) : "unlimited"
      status.textContent = days ? "Next pause at " + new Date(deadline).toLocaleString() : "No scheduled pause."
    }
    const remaining = deadline - Date.now()
    if (days && remaining <= 0) {
      if (!dialog.open) dialog.showModal()
      return
    }
    if (dialog.open) dialog.close()
    // Browser timeout delays are signed 32-bit integers. Keep the original deadline.
    if (days) timer = window.setTimeout(sync, Math.min(remaining, 24 * 60 * 60 * 1000))
  }

  function save(duration: number) {
    if (!key || workspaceStorageKey(prefix) !== key) return
    try {
      if (durations.includes(duration)) {
        localStorage.setItem(key, JSON.stringify({ days: duration, deadline: Date.now() + duration * 86_400_000 }))
      } else {
        localStorage.removeItem(key)
      }
    } catch {
      dialog?.close()
      if (status) status.textContent = "Could not save the timer. Allow browser storage and try again."
      return
    }
    sync()
  }

  dialog.addEventListener("cancel", event => event.preventDefault(), { signal })
  dialog.addEventListener("keydown", event => event.stopPropagation(), { signal })
  dialog.querySelector("button")?.addEventListener("click", () => save(days), { signal })
  const apply = document.getElementById("browser-pause-apply")
  apply?.addEventListener("click", () => save(Number(apply.dataset.duration)), { signal })
  window.addEventListener("storage", event => {
    if (!event.key || event.key === key) sync()
  }, { signal })
  window.addEventListener("pageshow", sync, { signal })
  document.addEventListener("visibilitychange", sync, { signal })
  signal.addEventListener("abort", () => window.clearTimeout(timer), { once: true })
  sync()
}
