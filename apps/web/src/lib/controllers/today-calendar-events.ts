/**
 * Today Calendar Events — G28
 *
 * @domain tasks
 * @bounded-context tasks (presentation)
 *
 * Fetches today's HA calendar events and renders them
 * in the calendar events section of the Today page.
 */

import type { ListenerManager } from "../managed-listeners"
import { resolveTimezone } from "../date"
import { calendarContextCurrent, loadCalendarDay } from "../calendar-feed-client"
import { currentTaskApiContext } from "../task-api"
import { householdToday } from "../quick-add"

export async function setupCalendarEvents(lm: ListenerManager): Promise<void> {
  const section = document.getElementById("section-calendar-events")
  const list = document.getElementById("calendar-events-list")
  const countEl = document.getElementById("calendar-events-count")
  if (!section || !list || !countEl) return

  const timeZone = resolveTimezone(typeof window !== "undefined" ? window.mSettings?.timezone : undefined)
  const todayStr = householdToday()

  const context = currentTaskApiContext()
  const warn = (partial: boolean) => {
    const message = document.createElement("p")
    message.setAttribute("role", "status")
    message.textContent = window.mI18n?.get(partial ? "today_calendar.partial" : "today_calendar.unavailable") ?? ""
    list.prepend(message)
  }
  try {
    const { events: allEvents, partial, available } = await loadCalendarDay(todayStr, timeZone, 100, lm.signal)
    if (lm.signal.aborted || !calendarContextCurrent(context) || (!allEvents.length && !partial && available)) return

    // Render
    countEl.textContent = available ? `(${allEvents.length})` : ""
    section.style.display = ""
    list.replaceChildren(
      ...allEvents.map(evt => {
        const startDate = new Date(evt.start)
        const endDate = new Date(evt.end ?? evt.start)
        const isAllDay = !evt.start.includes("T")
        const timeStr = isAllDay
          ? "All day"
          : `${startDate.toLocaleTimeString([], { hour: "2-digit", minute: "2-digit", timeZone })} – ${endDate.toLocaleTimeString([], { hour: "2-digit", minute: "2-digit", timeZone })}`

        const card = document.createElement("div")
        card.className = "calendar-event-card card"
        card.title = evt.description ?? ""

        const timeDiv = document.createElement("div")
        timeDiv.className = "calendar-event-card__time"
        timeDiv.textContent = timeStr

        const titleDiv = document.createElement("div")
        titleDiv.className = "calendar-event-card__title"
        titleDiv.textContent = evt.summary

        const sourceDiv = document.createElement("div")
        sourceDiv.className = "calendar-event-card__source"
        sourceDiv.textContent = evt.entity.replace(/^calendar\./, "").replace(/_/g, " ")

        card.append(timeDiv, titleDiv, sourceDiv)
        return card
      }),
    )
    if (partial || !available) warn(available)
  } catch {
    if (lm.signal.aborted || !calendarContextCurrent(context)) return
    list.replaceChildren()
    countEl.textContent = ""
    section.style.display = ""
    warn(false)
  }
}
