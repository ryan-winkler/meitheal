/**
 * Today Evening Review — G34
 *
 * @domain tasks
 * @bounded-context tasks (presentation)
 *
 * Shows an evening review banner after 6 PM when incomplete tasks exist.
 * Offers "snooze all to tomorrow" or dismiss.
 */

import { createSpriteIconElement } from "../../generated/icon-registry"
import type { ListenerManager } from "../managed-listeners"
import { taskApi } from "../task-api-client"
import { showToast } from "../toast"

const EVENING_REVIEW_KEY = "meitheal-evening-review-dismissed"

function localDateKey(date: Date): string {
  return `${date.getFullYear()}-${String(date.getMonth() + 1).padStart(2, "0")}-${String(date.getDate()).padStart(2, "0")}`
}

function rememberDismissal(date: string): void {
  try { localStorage.setItem(EVENING_REVIEW_KEY, date) } catch { /* Storage can be blocked in embedded contexts. */ }
}

export function setupEveningReview(
  container: HTMLElement,
  lm: ListenerManager,
) {
  container.querySelector(".evening-review-banner")?.remove()
  const now = new Date()
  const currentHour = now.getHours()
  if (currentHour < 18) return // Only show after 6 PM

  // Check if already dismissed today
  const todayStr = localDateKey(now)
  try {
    if (localStorage.getItem(EVENING_REVIEW_KEY) === todayStr) return
  } catch { /* Continue the review when storage is unavailable. */ }

  const stats = container.querySelector("#daily-stats-container")
  if (!stats) return
  // Replay can replace rows or supply the first task after the page opens.
  const openIds = () => new Set(Array.from(container.querySelectorAll<HTMLElement>(".tli[data-id]:not(.tli--done)"), row => row.dataset.id!))

  const banner = document.createElement("div")
  banner.className = "evening-review-banner"
  banner.style.cssText = `
    background: var(--bg-card); border: 1px solid var(--border);
    border-radius: var(--radius-md, 8px); padding: 12px;
    display: flex; flex-wrap: wrap; align-items: center; gap: 8px; font-size: 14px;
  `
  const iconSpan = document.createElement("span")
  iconSpan.style.fontSize = "20px"
  iconSpan.setAttribute("aria-hidden", "true")
  iconSpan.append(createSpriteIconElement("clock", { size: 20 }))

  const bodyDiv = document.createElement("div")
  bodyDiv.style.cssText = "flex: 1 1 12rem; min-width: 0;"
  const strong = document.createElement("strong")
  strong.textContent = "Evening Review"
  const subDiv = document.createElement("div")
  subDiv.style.cssText = "font-size: 12px; color: var(--text-muted); margin-top: 2px;"
  bodyDiv.append(strong, subDiv)

  const snoozeBtn = document.createElement("button")
  snoozeBtn.type = "button"
  snoozeBtn.className = "btn btn-sm evening-snooze-all"
  snoozeBtn.title = "Snooze all to tomorrow"
  snoozeBtn.style.cssText = "font-size: 12px; min-height: 44px;"
  snoozeBtn.textContent = "Snooze All"

  const dismissBtn = document.createElement("button")
  dismissBtn.type = "button"
  dismissBtn.className = "btn btn-sm evening-dismiss"
  dismissBtn.title = "Dismiss"
  dismissBtn.setAttribute("aria-label", "Dismiss evening review")
  dismissBtn.style.cssText = "font-size: 12px; padding: 4px 8px; min-height: 44px; min-width: 44px;"
  dismissBtn.textContent = "✕"

  banner.replaceChildren(iconSpan, bodyDiv, snoozeBtn, dismissBtn)

  let dismissed = false
  const refresh = () => {
    if (dismissed) return
    const count = openIds().size
    if (!count) return banner.remove()
    subDiv.textContent = `${count} task${count === 1 ? "" : "s"} still open. Snooze them until tomorrow if needed.`
    if (!banner.isConnected) stats.after(banner)
  }
  refresh()

  const dismiss = () => {
    dismissed = true
    rememberDismissal(todayStr)
    banner.remove()
  }
  lm.on(dismissBtn, "click", dismiss)

  lm.on(snoozeBtn, "click", async () => {
    const ids = [...openIds()]
    if (!ids.length) return refresh()
    snoozeBtn.disabled = true
    const tomorrow = new Date()
    tomorrow.setDate(tomorrow.getDate() + 1)
    const dateStr = localDateKey(tomorrow)

    try {
      await Promise.all(ids.map(id => taskApi.updateTask(id, { due_date: dateStr })))
      showToast("common.task_snoozed")
      dismiss()
      lm.onTimeout(() => document.dispatchEvent(new CustomEvent("meitheal:tasks-changed", { detail: { action: "today-evening-reschedule" } })), 500)
    } catch {
      snoozeBtn.disabled = false
      showToast("common.failed", "error")
    }
  })
  return refresh
}
