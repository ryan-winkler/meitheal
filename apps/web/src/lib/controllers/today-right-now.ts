import { calendarContextCurrent } from "../calendar-feed-client"
import type { ListenerManager } from "../managed-listeners"
import { currentTaskApiContext, taskApiHeaders } from "../task-api"
import type { RightNow } from "../today-right-now"

export function setupRightNow(lm: ListenerManager) {
  const panel = document.querySelector<HTMLDetailsElement>("#today-now")
  const details = panel?.querySelector<HTMLInputElement>("[data-show-details]")
  const presence = panel?.querySelector<HTMLInputElement>("[data-show-presence]")
  const list = panel?.querySelector<HTMLElement>("[data-now-list]")
  const status = panel?.querySelector<HTMLElement>("[data-now-status]")
  const context = currentTaskApiContext()
  if (!panel || !list || !status || !details || !context) return

  let pending: AbortController | undefined
  const clear = () => {
    pending?.abort()
    list.replaceChildren()
    status.textContent = ""
  }

  const update = async (keepRows = false) => {
    if (!panel.open || document.hidden || !calendarContextCurrent(context)) {
      clear()
      details.checked = false
      if (presence) presence.checked = false
      return
    }
    if (presence) {
      presence.disabled = !details.checked
      if (presence.disabled) presence.checked = false
    }
    if (!keepRows) {
      clear()
      status.textContent = "Reading today’s calendar…"
    }
    pending?.abort()
    pending = new AbortController()
    const signal = AbortSignal.any([lm.signal, pending.signal, AbortSignal.timeout(10_000)])
    const query = new URLSearchParams()
    if (details.checked) query.set("details", "1")
    if (presence?.checked) query.set("presence", "1")
    try {
      const response = await fetch("/api/calendar/right-now?" + query, {
        headers: taskApiHeaders(context), cache: "no-store", signal, redirect: "error",
      })
      if (!response.ok) throw new Error()
      const data: RightNow = await response.json()
      signal.throwIfAborted()
      if (!calendarContextCurrent(context)) return clear()
      list.replaceChildren(...data.rows.map(row => {
        const card = document.createElement("li")
        const label = document.createElement("strong")
        label.textContent = row.name + (row.presence ? " · " + row.presence : "")
        card.append(label)
        const show = (name: string, events: typeof row.current) => {
          const line = document.createElement("p")
          line.textContent = name + " · " + (events.map(item => item.time + " " + item.title).join(" / ") || "—")
          card.append(line)
        }
        show("Now", row.current)
        show("Next", row.next)
        return card
      }))
      status.textContent = data.truncated ? "Some events are omitted. Open Calendar to review."
        : data.rows.length ? "" : "No events left today."
    } catch {
      if (lm.signal.aborted || signal.aborted && signal.reason?.name !== "TimeoutError") return
      clear()
      status.textContent = "Schedule unavailable. Retrying in a minute."
    }
  }

  details.checked = false
  if (presence) presence.checked = false
  lm.on(panel, "toggle", () => void update())
  lm.on(panel, "change", () => void update())
  lm.on(document, "visibilitychange", () => void update())
  lm.on(document, "meitheal:board-hidden", clear)
  lm.on(document, "meitheal:board-revoked", clear)
  lm.on(document, "meitheal:board-verified", () => {
    if (panel.open && !list.childElementCount && !status.textContent) void update()
  })
  lm.on(window, "pagehide", clear)
  lm.onInterval(() => { if (panel.open) void update(true) }, 60_000)
}
