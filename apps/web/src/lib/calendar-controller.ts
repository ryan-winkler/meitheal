import { fetchCalendarEntities, loadCalendarRange, type CalendarEventRecord } from "./calendar-feed-client"
import { currentTaskApiContext, taskApiHeaders, type TaskApiContext } from "./task-api"
import { sameTaskApiContext } from "./task-api-client"
import type { TaskKind } from "@meitheal/domain-tasks"
import { CALENDAR_AREA_APPLIED_EVENT, CALENDAR_AREA_REQUEST_EVENT, getRememberedAreaId } from "@lib/area-selector-controller"
import { CALENDAR_FILTER_STATE_EVENT, readCalendarTaskFilters } from "@lib/calendar-task-filter"
import { createClientLogger } from "@lib/client-logger"
import type { TaskWorkBlock } from "@domains/tasks"
import { formatTaskWorkBlock } from "./work-block-display"
import { calendarDayFromInput, calendarEventDay, calendarOccurrenceStartKey, linkedCalendarOccurrenceKey, compareCalendarStarts, formatCalendarEventTime, formatTimeInZone, normalizeCalendarEventSummary, shiftCalendarDay } from "@lib/date"
import { containTabFocus } from "@lib/focus-trap"
import { updateKanbanFilters, type KanbanFilters } from "@lib/kanban-query"
import { createTablerSvgElement, mapEntityEmojiToTabler, type TablerIconName } from "@lib/tabler-svg"
import { openTaskDetailHandoff } from "@lib/task-detail-handoff"
import { replaceTaskBackgroundUrl, taskBackgroundUrl } from "@lib/task-page-url"
import { getStatusDef } from "@lib/status-config"
import { parseCalendarViewMode } from "./calendar-view-range"
import { activePanelLink } from "./work-link"
import { showToast } from "@lib/toast"

interface LinkedCalendarEvent {
  originalStart?: string
  id: string
  title: string
  start: string
  entity: string | null
  uid: string | null
  providerSummary: string | null
}

interface DayScheduleItem {
  time: string | null
  row: HTMLElement
}

const log = createClientLogger("tasks", "calendar-shell")
const loading = "Loading…"
// Node's 16 KiB request-header limit also includes the request target and
// browser headers. Leave room for ingress headers and the refresh marker.
const monthTargetLimit = 14_000
const dayButton = ".cal-cell[role=button]"

export function initCalendarPage(signal: AbortSignal): void {
  const byId = (id: string) => document.getElementById(id)
  const shell = byId("calendar-shell")
  if (!shell) return
  const initialMonth = shell.querySelector<HTMLElement>("[data-calendar-month]")
  const status = shell.querySelector<HTMLElement>("[data-calendar-status]")
  const retry = shell.querySelector<HTMLButtonElement>("[data-calendar-retry]")
  const ruleError = shell.querySelector<HTMLElement>("[data-calendar-rule-error]")
  const filterIsland = byId("cal-filter-island")
  const drawer = byId("day-drawer")
  const closeButton = byId("day-drawer-close")
  const panel = drawer?.querySelector<HTMLElement>('[role="dialog"]')
  const drawerTitle = byId("day-drawer-title")
  const drawerEvents = byId("day-drawer-event-items")
  const drawerTasks = byId("day-drawer-task-items")
  const drawerEventStatus = byId("day-drawer-event-status")
  const drawerTaskStatus = byId("day-drawer-task-status")
  const queryMoreTasks = byId("day-drawer-more-tasks") as HTMLButtonElement | null
  const eventsSection = drawer?.querySelector<HTMLElement>("[data-calendar-events-section]")
  if (!initialMonth || !status || !retry || !drawer || !panel || !closeButton || !drawerTitle ||
    !drawerEvents || !drawerTasks || !drawerEventStatus || !drawerTaskStatus ||
    !queryMoreTasks || !eventsSection || shell.dataset.calendarReady === "true") return
  const moreTasks = queryMoreTasks

  shell.dataset.calendarReady = "true"
  const calendarContext = currentTaskApiContext()
  let timezone = shell.dataset.timezone || "Europe/Dublin"
  let month = initialMonth
  let desired = taskBackgroundUrl()
  let applied = new URL(desired)
  let retryTarget = initialMonth.dataset.calendarAvailable === "false" ? new URL(applied) : undefined
  let refreshRequest: AbortController | undefined
  let previewsRequest: AbortController | undefined
  let drawerRequest: AbortController | undefined
  let drawerDate = ""
  let drawerFocusFrame = 0
  let loadMoreDueTasks: (() => void) | undefined
  let previousOverflow = ""
  let refreshCount = 0
  let rejectedFilterChange = ""
  let calendarSources: Promise<string[]> | undefined
  const readCalendarSources = () => calendarSources ??= fetchCalendarEntities(
    AbortSignal.any([signal, AbortSignal.timeout(10_000)]), calendarContext,
  ).finally(() => {
    calendarSources = undefined
  })

  function announce(message: string) {
    status!.hidden = !message
    status!.textContent = message
    retry!.hidden = !retryTarget
  }

  let dayViewRequest: AbortController | undefined

  function createSkeletonRows(count = 2): HTMLElement[] {
    return Array.from({ length: count }, (_, idx) => {
      const row = document.createElement("div")
      row.className = idx === count - 1 ? "cal-skeleton-row cal-skeleton-row--short" : "cal-skeleton-row"
      row.setAttribute("aria-hidden", "true")
      return row
    })
  }

  function hydrateDayView() {
    dayViewRequest?.abort()
    const dayHost = month.querySelector<HTMLElement>("[data-cal-day-view]")
    const date = dayHost?.dataset.calDayView
    if (!dayHost || !date) return
    const context = currentTaskApiContext()
    if (!context || !calendarContext || context.boardId !== calendarContext.boardId || context.actorKey !== calendarContext.actorKey) return

    const schedule = dayHost.querySelector<HTMLElement>("[data-cal-hourly]")!
    const allDay = schedule.querySelector<HTMLElement>("#cal-day-allday-strip")!
    const grid = schedule.querySelector<HTMLElement>(".cal-hourly-grid-wrap")!
    const hours = [...grid.querySelectorAll<HTMLElement>("[data-hour]")]
    const workStatus = dayHost.querySelector<HTMLElement>("#cal-day-view-task-status")!
    const eventsStatus = dayHost.querySelector<HTMLElement>("#cal-day-view-event-status")
    const req = new AbortController()
    dayViewRequest = req
    const linked = AbortSignal.any([signal, req.signal, AbortSignal.timeout(10_000)])
    const current = () => dayViewRequest === req && !req.signal.aborted && !signal.aborted
    const filters = new URLSearchParams([...applied.searchParams].filter(([key]) => agendaFilterKeys.has(key))).toString()
    let tasks: DayScheduleItem[] = []
    let saved: LinkedCalendarEvent[] | null | undefined
    let live: Awaited<ReturnType<typeof loadCalendarRange>> | undefined
    workStatus.textContent = loading
    if (eventsStatus) eventsStatus.textContent = loading

    const now = formatTimeInZone(new Date(), timezone)
    if (schedule.dataset.isToday === "true" && now) hours[Number(now.slice(0, 2))]?.classList.add("is-current-hour")
    let initialTop = grid.scrollTop ? null : hours[6]?.offsetTop ?? 0
    if (initialTop !== null) grid.scrollTop = initialTop

    function render() {
      const active = schedule.contains(document.activeElement) ? document.activeElement as HTMLElement : null
      const events: DayScheduleItem[] = []
      const addEvent = (title: string, start: string, savedEvent?: LinkedCalendarEvent) => {
        const { time, label } = connectedDayTiming(start, date!, timezone)
        const row = agendaItem("calendar-event", title, label, savedEvent?.id)
        if (savedEvent) row.dataset.occurrenceKey = linkedCalendarOccurrenceKey(savedEvent, timezone)
        events.push({ time, row })
      }
      if (eventsStatus) {
        for (const event of saved ?? []) addEvent(event.title, event.start, event)
        for (const event of distinctLiveCalendarEvents(live?.events ?? [], saved ?? [], timezone)) addEvent(event.summary, event.start)
        eventsStatus.textContent = [
          saved === null ? "Saved calendar links couldn’t load." : "",
          live ? !live.available ? "Live Home Assistant calendars couldn’t refresh."
            : live.partial ? "Some live Home Assistant calendars couldn’t refresh." : "" : loading,
        ].filter(Boolean).join(" ")
      }
      const buckets = hours.map(() => [] as HTMLElement[])
      const untimed: HTMLElement[] = []
      const items = [...tasks, ...events].sort((a, b) => (a.time ?? "").localeCompare(b.time ?? ""))
      for (const { time, row } of items) {
        if (!time) untimed.push(row)
        else buckets[Number(time.slice(0, 2))]?.push(row)
      }
      const startAtSchedule = initialTop !== null && grid.scrollTop === initialTop
      allDay.replaceChildren(...untimed)
      hours.forEach((hour, index) => hour.lastElementChild?.replaceChildren(...buckets[index]!))
      const firstHour = buckets.findIndex(bucket => bucket.length)
      if (firstHour >= 0) {
        if (startAtSchedule) grid.scrollTop = hours[firstHour]?.offsetTop ?? 0
        initialTop = null
      }
      if (active && document.activeElement === document.body) {
        const replacement = active.isConnected ? active : items.find(({ row }) =>
          row.dataset.occurrenceKey && row.dataset.occurrenceKey === active.dataset.occurrenceKey)?.row
        replacement?.focus({ preventScroll: true })
      }
    }

    if (eventsStatus) {
      const ranges = dayHost.dataset.dayRanges
      void loadCalendarRange(date, shiftCalendarDay(date, 1), timezone, 5, readCalendarSources, linked,
        ranges ? JSON.parse(ranges) : undefined).then(result => {
        if (!current()) return
        live = result
        render()
      }).catch(() => {
        if (!current()) return
        live = { events: [], available: false, partial: false }
        render()
      })
    }

    void loadDrawerTasks({ date, filters, offset: 0, limit: 100 }, timezone, linked, context).then(({ items, linkedEvents }) => {
      if (!current()) return
      saved = linkedEvents
      tasks = items ?? []
      workStatus.textContent = !items ? "Couldn’t load this day’s agenda." : items.length ? "" : "No matching tasks or local events"
      render()
    }).catch(() => {
      if (!current()) return
      workStatus.textContent = "Couldn’t load this day’s agenda."
      saved = null
      render()
    })
  }

  let mobileAgendaRequest: AbortController | undefined
  const mobileViewport = window.matchMedia("(max-width: 768px)")
  function hydrateMobileAgenda(selectedDate?: string) {
    if (!mobileViewport.matches) return
    const agendaHost = month.querySelector<HTMLElement>("#cal-mobile-agenda")
    if (!agendaHost) return
    const date = selectedDate || agendaHost.dataset.mobileAgendaDate || month.dataset.calendarAnchor
    if (!date) return
    agendaHost.dataset.mobileAgendaDate = date

    // Update date gutter ("8 Wed")
    const dt = new Date(`${date}T00:00:00Z`)
    const dayNumEl = agendaHost.querySelector<HTMLElement>("#cal-mobile-agenda-daynum")
    const dowEl = agendaHost.querySelector<HTMLElement>("#cal-mobile-agenda-dow")
    const gutterEl = agendaHost.querySelector<HTMLElement>("#cal-mobile-agenda-gutter")
    const streamEl = agendaHost.querySelector<HTMLElement>("#cal-mobile-agenda-items")
    if (!streamEl) return
    if (dayNumEl && !Number.isNaN(dt.getTime())) dayNumEl.textContent = String(dt.getUTCDate())
    if (dowEl && !Number.isNaN(dt.getTime())) dowEl.textContent = dt.toLocaleDateString("en-US", { weekday: "short", timeZone: "UTC" })
    const isToday = date === agendaHost.dataset.todayStr
    gutterEl?.classList.toggle("is-today", isToday)

    // Highlight selected cell in mini-month
    month.querySelectorAll(".cal-cell.cal-selected").forEach(c => c.classList.remove("cal-selected"))
    month.querySelector(`.cal-cell[data-date="${CSS.escape(date)}"]`)?.classList.add("cal-selected")

    const context = currentTaskApiContext()
    if (!context || !calendarContext || context.boardId !== calendarContext.boardId || context.actorKey !== calendarContext.actorKey) return

    mobileAgendaRequest?.abort()
    const req = new AbortController()
    mobileAgendaRequest = req
    const linked = AbortSignal.any([signal, req.signal, AbortSignal.timeout(10_000)])
    const filters = new URLSearchParams([...applied.searchParams].filter(([key]) => agendaFilterKeys.has(key))).toString()
    streamEl.replaceChildren(...createSkeletonRows(2))

    void loadDrawerTasks({ date, filters, offset: 0, limit: 50 }, timezone, linked, context).then(({ rows, linkedEvents }) => {
      if (mobileAgendaRequest !== req || linked.aborted) return
      const palette = ["#16a34a", "#0284c7", "#ae3ec9", "#ea580c", "#0d9488"]
      let idx = 0
      const cards: HTMLElement[] = []
      for (const ev of linkedEvents ?? []) {
        const card = document.createElement("button")
        card.type = "button"
        card.className = "cal-gcal-event"
        card.dataset.taskId = ev.id
        card.style.setProperty("--cal-ev-bg", palette[idx++ % palette.length]!)
        const t = document.createElement("span")
        t.className = "cal-gcal-event__title"
        t.textContent = ev.title
        const m = document.createElement("span")
        m.className = "cal-gcal-event__meta"
        m.textContent = formatCalendarEventTime(ev.start, timezone) || "All day"
        card.append(t, m)
        cards.push(card)
      }
      for (const row of rows ?? []) {
        const card = document.createElement("button")
        card.type = "button"
        card.className = "cal-gcal-event"
        if (row.dataset.taskId) card.dataset.taskId = row.dataset.taskId
        card.style.setProperty("--cal-ev-bg", palette[idx++ % palette.length]!)
        const t = document.createElement("span")
        t.className = "cal-gcal-event__title"
        t.textContent = row.querySelector(".day-drawer-item-title")?.textContent?.trim() || "Task"
        const metaText = row.querySelector(".day-drawer-item-meta")?.textContent?.trim() || ""
        card.append(t)
        if (metaText) {
          const m = document.createElement("span")
          m.className = "cal-gcal-event__meta"
          m.textContent = metaText
          card.append(m)
        }
        cards.push(card)
      }
      if (cards.length) {
        if (isToday) {
          const divider = document.createElement("div")
          divider.className = "cal-mobile-now-divider"
          divider.setAttribute("aria-hidden", "true")
          cards.splice(Math.min(1, cards.length), 0, divider)
        }
        streamEl.replaceChildren(...cards)
      } else {
        const empty = document.createElement("div")
        empty.className = "cal-mobile-agenda__empty"
        const txt = document.createElement("span")
        txt.textContent = "No tasks or events scheduled"
        const addBtn = document.createElement("button")
        addBtn.type = "button"
        addBtn.className = "btn btn-sm btn-secondary"
        addBtn.dataset.dayViewAdd = "task"
        addBtn.dataset.date = date
        addBtn.textContent = "+ Add"
        empty.append(txt)
        if (byId("cal-mobile-fab")) empty.append(addBtn)
        streamEl.replaceChildren(empty)
      }
    }).catch(() => {
      if (mobileAgendaRequest !== req || linked.aborted) return
      streamEl.replaceChildren()
    })
  }

  mobileViewport.addEventListener("change", () => {
    if (mobileViewport.matches) hydrateMobileAgenda()
    else mobileAgendaRequest?.abort()
  }, { signal })

  let countdownTimer: number | undefined
  function updateCountdown() {
    clearTimeout(countdownTimer)
    const display = month.querySelector("[data-countdown]")
    if (!display || signal.aborted) return
    const now = Date.now()
    const remaining = Array.from(month.querySelectorAll<HTMLElement>(".household-ticket[data-start]"))
      .filter(el => Number(el.dataset.start) > now)
      .sort((a, b) => Number(a.dataset.start) - Number(b.dataset.start))[0]
    const ms = Number(remaining?.dataset.start) - now
    const minutes = Math.ceil(ms / 60_000)
    const time = minutes >= 1440 ? Math.floor(minutes / 1440) + "d " + Math.floor(minutes % 1440 / 60) + "h"
      : minutes > 59 ? Math.floor(minutes / 60) + "h " + minutes % 60 + "m" : minutes + "m"
    display.textContent = remaining ? "In " + time + " · " + remaining.querySelector("strong")?.textContent
      : "No upcoming event in this view"
    if (remaining) countdownTimer = window.setTimeout(updateCountdown, ms % 60_000 || 60_000)
  }
  signal.addEventListener("abort", () => clearTimeout(countdownTimer), { once: true })

  function previewEvents() {
    updateCountdown()
    previewsRequest?.abort()
    hydrateDayView()
    hydrateMobileAgenda()
    if (month.dataset.calendarEvents !== "true") return
    previewsRequest = new AbortController()
    const lifetime = AbortSignal.any([signal, previewsRequest.signal])
    void loadInlineEventPreviews(month, timezone, readCalendarSources, lifetime)
  }

  function focusMonthDay(date?: string) {
    const cell = date && month.querySelector<HTMLElement>(`.cal-cell[data-date="${CSS.escape(date)}"]`)
    const target = cell || month.querySelector<HTMLElement>(".cal-today-btn")
    target?.focus()
  }

  function restoreFilterControls(url = applied, keepSearch = false) {
    document.dispatchEvent(new CustomEvent(CALENDAR_FILTER_STATE_EVENT, {
      detail: { ...readCalendarTaskFilters(url.searchParams), keepSearch, keepRulesDraft: ruleError?.hidden === false },
    }))
  }

  const unavailable = "Calendar data could not load."
  const refreshFailure = () => month.dataset.calendarAvailable === "false"
    ? unavailable : "Couldn’t apply calendar changes. The previous results are still shown."

  async function refresh(url: URL, background = false) {
    const preserveRetry = background && url.search === applied.search && retryTarget && retryTarget.search !== url.search
    refreshRequest?.abort()
    const request = new AbortController()
    refreshRequest = request
    desired = url
    month.setAttribute("aria-busy", "true")
    retry!.setAttribute("aria-disabled", "true")
    announce("Loading calendar…")

    try {
      const requestUrl = new URL(url, window.location.origin)
      if (requestUrl.origin !== window.location.origin) throw new Error("Calendar request origin mismatch")
      requestUrl.hash = ""
      requestUrl.searchParams.set("calendarRefresh", `${performance.timeOrigin}-${++refreshCount}`)
      const response = await fetch(requestUrl.pathname + requestUrl.search, { // nosemgrep
        signal: AbortSignal.any([signal, request.signal, AbortSignal.timeout(10_000)]),
        redirect: "error",
        cache: "no-store",
      })
      if (!response.ok) throw new Error("Calendar request failed")
      const html = new DOMParser().parseFromString(await response.text(), "text/html")
      const nextShell = html.querySelector<HTMLElement>("#calendar-shell")
      const nextMonth = nextShell?.querySelector<HTMLElement>('[data-calendar-month][data-calendar-available="true"]')
      if (request.signal.aborted || signal.aborted) return
      if (!nextMonth) throw new Error("Calendar response unavailable")
      timezone = nextShell?.dataset.timezone || timezone
      shell!.dataset.timezone = timezone
      const active = document.activeElement
      const activeDay = active?.closest<HTMLElement>(".cal-cell")?.dataset.date
      const activeNavigation = active?.closest<HTMLElement>("[data-calendar-nav]")?.dataset.calendarNav
      month.replaceWith(nextMonth)
      month = nextMonth
      month.querySelector("#cal-mobile-filter-toggle")?.setAttribute(
        "aria-expanded", String(filterIsland?.classList.contains("is-mobile-open") ?? false),
      )

      replaceTaskBackgroundUrl(url)
      const previousArea = readCalendarTaskFilters(applied.searchParams).area
      applied = new URL(url)
      const area = readCalendarTaskFilters(applied.searchParams).area
      if (area !== undefined && area !== previousArea) {
        document.dispatchEvent(new CustomEvent(CALENDAR_AREA_APPLIED_EVENT, { detail: area }))
      }
      if (retryTarget && !preserveRetry) {
        retryTarget = undefined
        restoreFilterControls()
      }
      const hadRetryFocus = document.activeElement === retry
      announce(preserveRetry ? refreshFailure() : rejectedFilterChange)
      if (activeNavigation) month.querySelector<HTMLElement>(`[data-calendar-nav="${CSS.escape(activeNavigation)}"]`)?.focus()
      else if (activeDay || hadRetryFocus && retry!.hidden) focusMonthDay(activeDay)
      previewEvents()
      if (drawerDate) startDrawerRead(drawerDate)
    } catch {
      if (!request.signal.aborted && !signal.aborted) {
        if (!preserveRetry) retryTarget = new URL(url)
        desired = new URL(applied)
        restoreFilterControls()
        announce(refreshFailure())
      }
    } finally {
      if (request === refreshRequest) {
        refreshRequest = undefined
        retry!.removeAttribute("aria-disabled")
        month.removeAttribute("aria-busy")
      }
    }
  }

  function rejectFilters(message: string, editRules: boolean): false {
    const recovery = month.dataset.calendarAvailable === "false" ? unavailable : "The previous results are still shown."
    rejectedFilterChange = message
    if (editRules && ruleError?.closest(".filter-toolbar__advanced-panel:not(.hidden)")) {
      ruleError.hidden = false
      ruleError.textContent = message
    }
    restoreFilterControls(desired, true)
    const retryHint = retryTarget ? " Retry calendar repeats the earlier request." : ""
    announce(`${message} ${recovery}${retryHint}`)
    return false
  }

  function applyFilters(values: KanbanFilters, editRules = false): boolean {
    if (editRules && ruleError) ruleError.hidden = true
    const url = new URL(desired)
    const previous = readCalendarTaskFilters(url.searchParams)
    const next = { ...previous, ...values }
    if (JSON.stringify(previous) === JSON.stringify(next)) {
      if (rejectedFilterChange) {
        rejectedFilterChange = ""
        announce(retryTarget ? refreshFailure() : "")
      }
      return true
    }
    const sameRules = JSON.stringify(previous.advancedFilter) === JSON.stringify(next.advancedFilter)
    const savedRules = url.searchParams.getAll("advancedFilter")
    writeCalendarTaskFilters(url, next, sameRules && savedRules.length === 1 ? savedRules[0]! : null)
    const accepted = readCalendarTaskFilters(url.searchParams)
    if (next.advancedFilter?.conditions.length && !accepted.advancedFilter) {
      return rejectFilters("Shorten the Calendar rules or remove a condition.", editRules)
    }
    if (url.pathname.length + url.search.length > monthTargetLimit ||
      (next.labels?.length ?? 0) !== (accepted.labels?.length ?? 0)) {
      return rejectFilters("Remove a Calendar filter or shorten its values.", editRules)
    }
    rejectedFilterChange = ""
    void refresh(url)
    return true
  }

  function startDrawerRead(date: string) {
    const context = currentTaskApiContext()
    if (!context || !calendarContext || context.boardId !== calendarContext.boardId || context.actorKey !== calendarContext.actorKey) return
    drawerRequest?.abort()
    const currentRequest = new AbortController()
    drawerRequest = currentRequest
    const linked = AbortSignal.any([signal, currentRequest.signal, AbortSignal.timeout(10_000)])
    const focused = document.activeElement as HTMLElement | null
    const focusedTask = drawerTasks!.contains(focused) ? focused?.dataset.taskId : undefined
    const focusedEvent = drawerEvents!.contains(focused) ? focused?.dataset.occurrenceKey : undefined
    const restoreMore = focused === moreTasks
    if (focused && (restoreMore || drawerTasks!.contains(focused) || drawerEvents!.contains(focused))) closeButton?.focus()
    const showEvents = month.dataset.calendarEvents === "true"
    eventsSection!.hidden = !showEvents
    let live: Awaited<ReturnType<typeof loadCalendarRange>> | undefined
    let persisted: LinkedCalendarEvent[] | null | undefined
    let savedUnavailable = false
    function renderConnectedEvents() {
      if (!showEvents || persisted === undefined && live === undefined) return
      const activeId = drawerEvents!.contains(document.activeElement)
        ? (document.activeElement as HTMLElement).dataset.occurrenceKey : undefined
      const items = (persisted ?? []).map(event => {
        const row = agendaItem("calendar-event", event.title, connectedDayTiming(event.start, date, timezone).label, event.id)
        row.dataset.occurrenceKey = linkedCalendarOccurrenceKey(event, timezone)
        return { start: event.start, row }
      })
      for (const event of distinctLiveCalendarEvents(live?.events ?? [], persisted ?? [], timezone)) {
        items.push({ start: event.start, row: agendaItem("calendar-event", event.summary, connectedDayTiming(event.start, date, timezone).label) })
      }
      items.sort((a, b) => compareCalendarStarts(a.start, b.start, timezone))
      drawerEvents!.replaceChildren(...items.map(item => item.row))
      const notes: string[] = []
      if (!live || persisted === undefined) notes.push(loading)
      else if (!live.available || live.partial) notes.push(
        (live.available ? "Some live" : "Live") + " Home Assistant calendars couldn’t refresh. Reopen the day to retry.",
      )
      else if (!savedUnavailable && !items.length) notes.push("No calendar events")
      if (savedUnavailable) notes.push("Saved calendar links couldn’t load. Reopen the day to retry.")
      const feedback = notes.join("\n")
      if (drawerEventStatus!.textContent !== feedback) drawerEventStatus!.textContent = feedback
      const restoreId = activeId ?? focusedEvent
      if (restoreId && (activeId || document.activeElement === closeButton)) {
        const restore = items.find(item => item.row.dataset.occurrenceKey === restoreId)?.row ?? closeButton
        restore?.focus()
      }
    }
    if (showEvents) {
      drawerEvents!.replaceChildren(...createSkeletonRows(2))
      drawerEventStatus!.textContent = ""
      const ranges = month.querySelector<HTMLElement>(`.cal-cell[data-date="${CSS.escape(date)}"]`)?.dataset.dayRanges
      void loadCalendarRange(date, shiftCalendarDay(date, 1), timezone, 5, readCalendarSources, linked,
        ranges ? JSON.parse(ranges) : undefined).then(result => {
        if (drawerRequest !== currentRequest || currentRequest.signal.aborted || signal.aborted) return
        live = result
        renderConnectedEvents()
      }).catch(() => {
        if (drawerRequest === currentRequest && !currentRequest.signal.aborted && !signal.aborted) {
          live = { events: [], available: false, partial: false }
          renderConnectedEvents()
        }
      })
    }

    drawerTasks!.replaceChildren(...createSkeletonRows(2))
    const filters = new URLSearchParams([...applied.searchParams].filter(([key]) => agendaFilterKeys.has(key))).toString()
    moreTasks.hidden = true
    moreTasks.removeAttribute("aria-disabled")
    let offset = 0
    let busy = false
    const seen = new Set<string>()
    const limit = 100
    const loadDueTasks = async () => {
      if (busy || drawerRequest !== currentRequest || currentRequest.signal.aborted) return
      busy = true
      moreTasks.setAttribute("aria-disabled", "true")
      drawerTaskStatus!.textContent = loading
      const taskSignal = AbortSignal.any([signal, currentRequest.signal, AbortSignal.timeout(10_000)])
      let received = false
      try {
        const { rows, total, linkedEvents } = await loadDrawerTasks({ date, filters, offset, limit }, timezone, taskSignal, context)
        if (taskSignal.aborted) return
        received = true
        if (!offset) {
          drawerTasks!.replaceChildren()
          savedUnavailable = linkedEvents === null
          persisted = linkedEvents ?? persisted ?? null
          renderConnectedEvents()
        }
        if (!rows) throw new Error("Scheduled work unavailable")
        const fresh = rows.filter(row => {
          const id = row.dataset.taskId ?? ""
          if (seen.has(id)) return false
          seen.add(id)
          return true
        })
        drawerTasks!.append(...fresh)
        offset += rows.length
        const canLoadMore = rows.length > 0 && total > offset
        if (document.activeElement === moreTasks && (fresh.length || !canLoadMore)) {
          (fresh[0] ?? drawerTasks!.querySelector<HTMLElement>("[data-task-id]") ??
            closeButton)?.focus()
        }
        moreTasks.hidden = !canLoadMore
        moreTasks.textContent = canLoadMore ? `Load more items (${total - offset} remaining)` : "Load more items"
        if (offset === rows.length && document.activeElement === closeButton) {
          const restore = restoreMore && canLoadMore ? moreTasks : fresh.find(row => row.dataset.taskId === focusedTask)
          restore?.focus()
        }
        drawerTaskStatus!.textContent = !offset ? "No matching tasks or local events"
          : offset > rows.length && fresh.length ? `${fresh.length} more item${fresh.length === 1 ? '' : 's'} loaded` : ""
      } catch (error) {
        if (drawerRequest !== currentRequest || currentRequest.signal.aborted || signal.aborted) return
        log.warn("Could not load due tasks", error)
        if (!offset) {
          drawerTaskStatus!.textContent = "Couldn’t load this day’s agenda."
          if (!received) {
            savedUnavailable = true
            persisted ??= null
          }
          renderConnectedEvents()
        } else drawerTaskStatus!.textContent = "Couldn’t load more items."
        moreTasks.hidden = false
        moreTasks.textContent = "Retry agenda"
      } finally {
        if (drawerRequest === currentRequest) moreTasks.removeAttribute("aria-disabled")
        busy = false
      }
    }
    loadMoreDueTasks = () => void loadDueTasks()
    loadMoreDueTasks()
  }

  function openCell(target: EventTarget | null) {
    const cell = (target as Element | null)?.closest<HTMLElement>(dayButton)
    const date = cell?.dataset.date
    if (!date || drawerDate) return
    drawerDate = date
    drawerTitle!.textContent = new Date(`${date}T00:00:00Z`).toLocaleDateString("en-US", {
      weekday: "long", month: "long", day: "numeric", timeZone: "UTC",
    })
    previousOverflow = document.body.style.overflow
    document.body.style.overflow = "hidden"
    drawer!.setAttribute("aria-hidden", "false")
    function focusClose(remaining: number) {
      if (drawerDate !== date || panel!.contains(document.activeElement)) return
      closeButton!.focus({ preventScroll: true })
      if (remaining && document.activeElement !== closeButton) {
        drawerFocusFrame = requestAnimationFrame(() => focusClose(remaining - 1))
      }
    }
    focusClose(2)
    startDrawerRead(date)
  }

  function closeDrawer(restoreFocus = true) {
    if (!drawerDate) return
    const closedDay = drawerDate
    drawerDate = ""
    cancelAnimationFrame(drawerFocusFrame)
    drawerRequest?.abort()
    loadMoreDueTasks = undefined
    drawer!.setAttribute("aria-hidden", "true")
    document.body.style.overflow = previousOverflow
    if (restoreFocus) focusMonthDay(closedDay)
  }

  shell.addEventListener("reset", event => {
    if (event.target instanceof HTMLFormElement) event.target.closest("dialog")?.close()
  }, { signal })
  shell.addEventListener("submit", async event => {
    const form = event.target
    if (!(form instanceof HTMLFormElement) || !form.matches("[data-planner-form]")) return
    event.preventDefault()
    if (!calendarContext || !sameTaskApiContext(calendarContext, currentTaskApiContext())) return
    const button = form.querySelector<HTMLButtonElement>("[type=submit]")!
    if (button.disabled) return
    button.disabled = true
    const values = new FormData(form)
    const task = form.dataset.task
    const body = task ? { task, also: values.getAll("also") } : { settings: JSON.stringify(Object.fromEntries(values)) }
    const alert = form.querySelector("[role=alert]")!
    alert.textContent = "Saving…"
    try {
      const response = await fetch("/api/calendar/planner", {
        method: "POST", redirect: "error", signal: AbortSignal.any([signal, AbortSignal.timeout(10_000)]),
        headers: taskApiHeaders(calendarContext, { "content-type": "application/json" }),
        body: JSON.stringify({ ...body, version: form.closest<HTMLElement>("[data-version]")!.dataset.version }),
      })
      const data = await response.json()
      if (signal.aborted || !sameTaskApiContext(calendarContext, currentTaskApiContext())) return
      if (!response.ok || !data.ok) {
        alert.textContent = data.detail || "Refresh this Board and try again."
        return
      }
      form.closest("dialog")?.close()
      showToast("Household calendar saved", "success")
      await refresh(new URL(desired))
    } catch {
      alert.textContent = "Could not confirm your changes. Refresh the calendar before trying again."
    } finally { button.disabled = false }
  }, { signal })

  shell.addEventListener("click", event => {
    if (event.defaultPrevented) return
    const target = event.target as Element
    if (target.closest("[data-planner-print]")) return window.print()
    const also = target.closest<HTMLElement>("[data-also]")
    if (also) {
      const dialog = byId("household-also") as HTMLDialogElement
      if (dialog.querySelector<HTMLButtonElement>("[type=submit]")?.disabled) return
      const ticket = also.parentElement!.querySelector<HTMLElement>("[data-task-id]")!
      dialog.querySelector("form")!.dataset.task = ticket.dataset.taskId!
      dialog.querySelector("[data-also-title]")!.textContent = ticket.querySelector("strong")!.textContent
      dialog.querySelector("[role=alert]")!.textContent = ""
      const selected = new Set(JSON.parse(also.dataset.also!))
      for (const input of dialog.querySelectorAll("input")) input.checked = selected.has(input.value)
      dialog.showModal()
      return
    }
    const navLink = target.closest<HTMLAnchorElement>("[data-calendar-nav]")
    if (navLink) {
      if (event.button !== 0 || event.ctrlKey || event.metaKey || event.shiftKey || event.altKey) return
      event.preventDefault()
      const destination = new URL(navLink.href)
      const next = new URL(desired)
      for (const key of ["calView", "year", "month", "date", "planner", "span", "countdown"]) {
        const value = destination.searchParams.get(key)
        if (value === null) next.searchParams.delete(key)
        else next.searchParams.set(key, value)
      }
      next.hash = destination.hash || next.hash
      void refresh(next)
      return
    }
    const filterToggle = target.closest<HTMLButtonElement>("#cal-mobile-filter-toggle")
    if (filterToggle) {
      if (filterIsland) {
        const opened = filterIsland.classList.toggle("is-mobile-open")
        filterToggle.setAttribute("aria-expanded", String(opened))
        if (opened) filterIsland.querySelector<HTMLElement>("#calendar-search")?.focus()
      }
      return
    }
    const shareBtn = target.closest<HTMLButtonElement>("[data-calendar-share-day]")
    if (shareBtn) {
      const heading = month.querySelector<HTMLElement>("#calendar-month-heading")?.textContent?.trim() || "Meitheal Calendar"
      const view = new URL("/calendar", location.origin)
      const current = new URLSearchParams(location.search)
      if (current.has("calView")) view.searchParams.set("calView", parseCalendarViewMode(current.get("calView")))
      if (month.querySelector("[data-household]")) {
        view.searchParams.set("planner", current.get("planner") === "agenda" ? "agenda" : "people")
        if (current.get("span") === "3") view.searchParams.set("span", "3")
        if (current.get("countdown") === "on") view.searchParams.set("countdown", "on")
      }
      for (const key of ["year", "month", "date"]) {
        const value = current.get(key)?.trim()
        if (value && (key === "date" ? /^\d{4}-\d{2}-\d{2}$/ : /^\d{1,4}$/).test(value)) view.searchParams.set(key, value)
      }
      const shareUrl = window.__ingress_path ? activePanelLink(view.pathname + view.search) : view.href
      if (!shareUrl) return showToast("Open the calendar in the Home Assistant panel to share it.", "error")
      if (typeof navigator.share === "function") {
        void navigator.share({ title: heading, text: `${heading} — Meitheal`, url: shareUrl }).catch(() => {
          // User canceled share sheet
        })
      } else if (navigator.clipboard?.writeText) {
        void navigator.clipboard.writeText(shareUrl).then(() => {
          showToast("Calendar link copied", "success")
        }).catch(() => {
          showToast("Couldn’t copy calendar link", "error")
        })
      }
      return
    }
    const monthToggle = target.closest<HTMLButtonElement>("#cal-mobile-month-toggle")
    if (monthToggle) {
      const grid = month.querySelector<HTMLElement>("#cal-month-grid")
      if (grid) {
        const collapsed = grid.classList.toggle("is-collapsed")
        monthToggle.setAttribute("aria-expanded", String(!collapsed))
      }
      return
    }
    const dayAdd = target.closest<HTMLButtonElement>("[data-day-view-add]")
    if (dayAdd || target.closest("#cal-mobile-fab")) {
      const date = dayAdd?.dataset.date ?? month.querySelector<HTMLElement>("#cal-mobile-agenda")?.dataset.mobileAgendaDate ?? month.dataset.calendarAnchor
      if (date) window.__prefillTaskDate = date
      const kind: TaskKind = dayAdd?.dataset.dayViewAdd === "event" ? "calendar_event" : "standard_action"
      if (window.openNewTaskModal) window.openNewTaskModal(kind)
      else byId("kanban-bar-new-task")?.click()
      return
    }
    const gcalTaskId = target.closest<HTMLElement>(
      "[data-cal-hourly] [data-task-id], #cal-mobile-agenda-items [data-task-id], .household-ticket",
    )?.dataset.taskId
    if (gcalTaskId) {
      openTaskDetailHandoff(gcalTaskId)
      return
    }
    if (target.closest("#day-drawer-close, #day-drawer-backdrop")) {
      closeDrawer()
      return
    }
    const action = target.closest("#day-drawer-add-event, #day-drawer-add-task")
    if (action && drawerDate) {
      const kind: TaskKind = action.id === "day-drawer-add-event" ? "calendar_event" : "standard_action"
      window.__prefillTaskDate = drawerDate
      closeDrawer()
      if (window.openNewTaskModal) window.openNewTaskModal(kind)
      else byId("kanban-bar-new-task")?.click()
      return
    }
    const taskId = target.closest<HTMLElement>("#day-drawer-tasks [data-task-id], #day-drawer-events [data-task-id]")?.dataset.taskId
    if (taskId) {
      closeDrawer()
      openTaskDetailHandoff(taskId)
      return
    }
    // On mobile Month view, tapping a mini-month cell updates the inline split-agenda directly!
    if (mobileViewport.matches && month.dataset.calendarMode === "month") {
      const cell = target.closest<HTMLElement>(dayButton)
      const cellDate = cell?.dataset.date
      if (cellDate) {
        hydrateMobileAgenda(cellDate)
        return
      }
    }
    openCell(target)
  }, { signal })

  window.addEventListener("keydown", event => {
    const target = event.target
    if (event.defaultPrevented || !(target instanceof Element)) return
    if (drawerDate) {
      if (event.key === "Escape") {
        event.preventDefault()
        closeDrawer()
      } else {
        containTabFocus(panel, event)
      }
      return
    }
    if (event.key === "Escape" && mobileViewport.matches &&
        filterIsland?.classList.contains("is-mobile-open") &&
        (filterIsland.contains(target) || target.closest("#cal-mobile-filter-toggle"))) {
      event.preventDefault()
      filterIsland.classList.remove("is-mobile-open")
      const filterToggle = month.querySelector<HTMLButtonElement>("#cal-mobile-filter-toggle")
      filterToggle?.setAttribute("aria-expanded", "false")
      filterToggle?.focus()
      return
    }
    if ((event.key === "Enter" || event.key === " ") && target.matches(dayButton)) {
      event.preventDefault()
      openCell(target)
      return
    }
    // Single-key calendar range shortcuts (D / W / M / Y / T) when not editing text
    if (event.ctrlKey || event.metaKey || event.altKey) return
    if (target.matches("input, textarea, select, [contenteditable='true']") || target.closest("[role='dialog']")) return
    const key = event.key.toLowerCase()
    if (key === "d" || key === "w" || key === "m" || key === "y") {
      const shortcutLink = month.querySelector<HTMLAnchorElement>(`[data-calendar-shortcut="${key}"]`)
      if (shortcutLink) {
        event.preventDefault()
        event.stopImmediatePropagation()
        shortcutLink.click()
      }
    }
  }, { capture: true, signal })

  moreTasks.addEventListener("click", () => loadMoreDueTasks?.(), { signal })
  retry.addEventListener("click", () => {
    if (!refreshRequest && retryTarget) void refresh(new URL(retryTarget))
  }, { signal })
  document.addEventListener("meitheal:filter-change", event => {
    const detail = (event as CustomEvent<{ view: string; clear?: boolean; editRules?: boolean } & KanbanFilters>).detail
    if (detail?.view !== "calendar") return
    const { search, status, priority, rice, user, task_type, types, labels, promoted, advancedFilter } = detail
    const area = detail.clear ? { area: "" } : {}
    if (!applyFilters({ ...area, search, status, priority, rice, user, task_type, types, labels, promoted, advancedFilter } as KanbanFilters, detail.clear || detail.editRules)) {
      event.preventDefault()
    }
  }, { signal })
  document.addEventListener(CALENDAR_AREA_REQUEST_EVENT, event => {
    const area = (event as CustomEvent<{ areaId: string }>).detail.areaId
    applyFilters({ area })
  }, { signal })
  const refreshTasks = () => void refresh(new URL(desired), true)
  document.addEventListener("meitheal:tasks-changed", refreshTasks, { signal })
  document.addEventListener("meitheal:task-status-saved", refreshTasks, { signal })
  signal.addEventListener("abort", () => {
    dayViewRequest?.abort()
    delete shell.dataset.calendarReady
    closeDrawer(false)
  }, { once: true })

  // Fluid horizontal touch swipe navigation (Google Calendar-style prev/next day)
  let swipeStartX = 0
  let swipeStartY = 0
  let swipeStartTime = 0
  let swipeAxis: "x" | "y" | null = null
  let swipeSurface: HTMLElement | null = null
  const reducedMotion = () => typeof window.matchMedia === "function" && window.matchMedia("(prefers-reduced-motion: reduce)").matches

  const resetSwipeSurface = (el: HTMLElement | null) => {
    if (!el) return
    el.style.transition = reducedMotion() ? "" : "transform 200ms cubic-bezier(0.23, 1, 0.32, 1)"
    el.style.transform = ""
    window.setTimeout(() => {
      if (el.isConnected) el.style.transition = ""
    }, 220)
  }

  shell.addEventListener("touchstart", (e) => {
    if (e.touches.length !== 1 || drawerDate) return
    const target = e.target as Element | null
    const surface = target?.closest<HTMLElement>("[data-cal-hourly], #cal-mobile-agenda")
    if (!surface) return
    const touch = e.touches[0]!
    swipeStartX = touch.clientX
    swipeStartY = touch.clientY
    swipeStartTime = performance.now()
    swipeAxis = null
    swipeSurface = surface
    surface.style.transition = ""
  }, { passive: true, signal })

  shell.addEventListener("touchmove", (e) => {
    if (!swipeSurface || e.touches.length !== 1) return
    const touch = e.touches[0]!
    const dx = touch.clientX - swipeStartX
    const dy = touch.clientY - swipeStartY
    if (!swipeAxis) {
      if (Math.abs(dx) < 12 && Math.abs(dy) < 12) return
      swipeAxis = Math.abs(dx) > Math.abs(dy) * 1.25 ? "x" : "y"
    }
    if (swipeAxis === "x" && !reducedMotion()) {
      const clamped = Math.max(-110, Math.min(110, dx * 0.42))
      swipeSurface.style.transform = `translate3d(${clamped}px, 0, 0)`
    }
  }, { passive: true, signal })

  const finishSwipe = (e: TouchEvent) => {
    if (!swipeSurface) return
    const surface = swipeSurface
    const axis = swipeAxis
    swipeSurface = null
    swipeAxis = null
    const touch = e.changedTouches[0]
    if (axis !== "x" || !touch) {
      resetSwipeSurface(surface)
      return
    }
    const dx = touch.clientX - swipeStartX
    const dt = Math.max(1, performance.now() - swipeStartTime)
    const triggered = Math.abs(dx) >= 56 || (Math.abs(dx) >= 32 && dt < 240)
    if (!triggered) {
      resetSwipeSurface(surface)
      return
    }
    const direction = dx > 0 ? "previous" : "next"
    const navLink = month.querySelector<HTMLAnchorElement>(`[data-calendar-nav="${direction}"]`)
    if (navLink) {
      resetSwipeSurface(surface)
      navLink.click()
    } else {
      resetSwipeSurface(surface)
    }
  }
  shell.addEventListener("touchend", finishSwipe, { passive: true, signal })
  shell.addEventListener("touchcancel", () => {
    resetSwipeSurface(swipeSurface)
    swipeSurface = null
    swipeAxis = null
  }, { passive: true, signal })

  const rememberedArea = readCalendarTaskFilters(desired.searchParams).area === undefined ? getRememberedAreaId() : ""
  const shouldDefaultMobileDay = window.innerWidth <= 768
    && !desired.searchParams.has("calView")
    && !desired.searchParams.has("planner")
    && month.dataset.calendarMode !== "day"

  if (shouldDefaultMobileDay) {
    const mobileDayUrl = new URL(desired)
    mobileDayUrl.searchParams.set("calView", "day")
    if (rememberedArea) mobileDayUrl.searchParams.set("area", rememberedArea)
    void refresh(mobileDayUrl)
  } else {
    previewEvents()
    if (rememberedArea) applyFilters({ area: rememberedArea })
  }
}

const agendaFilterKeys = new Set(["project", "project_id", "area", "area_id", "board", "search", "user", "status", "priority",
  "rice", "types", "task_type", "label", "labels", "promoted", "advancedFilter"])

function writeCalendarTaskFilters(url: URL, filters: KanbanFilters, rawRules: string | null) {
  updateKanbanFilters(url, filters)
  if (filters.advancedFilter?.conditions.length) {
    url.searchParams.set("advancedFilter", rawRules ?? JSON.stringify(filters.advancedFilter))
  }
  url.searchParams.delete("area_id")
  if (filters.task_type) url.searchParams.set("task_type", filters.task_type)
  else url.searchParams.delete("task_type")
}

function distinctLiveCalendarEvents(events: CalendarEventRecord[], linked: LinkedCalendarEvent[], timezone: string): CalendarEventRecord[] {
  if (!linked.length) return events
  const key = (entity: string, start: string, identifier: string) =>
    JSON.stringify([entity, calendarOccurrenceStartKey(start, timezone), identifier])
  const byUid = new Set<string>()
  const savedCounts = new Map<string, number>()
  const liveCounts = new Map<string, number>()
  for (const row of linked) {
    if (!row.entity) continue
    const uid = row.uid?.trim()
    if (uid) byUid.add(key(row.entity, row.start, uid))
    const summary = normalizeCalendarEventSummary(row.providerSummary ?? "")
    if (summary) {
      const match = key(row.entity, row.start, summary)
      savedCounts.set(match, (savedCounts.get(match) ?? 0) + 1)
    }
  }
  for (const event of events) {
    const match = key(event.entity, event.start, normalizeCalendarEventSummary(event.summary))
    liveCounts.set(match, (liveCounts.get(match) ?? 0) + 1)
  }
  return events.filter(event => {
    const uid = typeof event.uid === "string" ? event.uid.trim() : ""
    if (uid) return !byUid.has(key(event.entity, event.start, uid))
    const match = key(event.entity, event.start, normalizeCalendarEventSummary(event.summary))
    return savedCounts.get(match) !== 1 || liveCounts.get(match) !== 1
  })
}

function agendaItem(icon: TablerIconName, title: string, meta: string, taskId?: string) {
  const item = document.createElement(taskId ? "button" : "div")
  item.className = "day-drawer-item"
  if (taskId) {
    item.dataset.taskId = taskId
    item.setAttribute("type", "button")
  }
  const content = document.createElement("span")
  content.className = "day-drawer-item-content"
  const heading = document.createElement("span")
  heading.className = "day-drawer-item-title"
  heading.textContent = title
  const caption = document.createElement("span")
  caption.className = "day-drawer-item-meta"
  caption.textContent = meta
  content.append(heading, caption)
  item.append(createTablerSvgElement(icon, 16, "day-drawer-item-icon"), content)
  return item
}

async function loadDrawerTasks(
  query: { date: string; filters: string; offset: number; limit: number },
  timezone: string,
  signal: AbortSignal,
  context: TaskApiContext,
) {
  if (!sameTaskApiContext(context, currentTaskApiContext())) throw new Error("Calendar context changed")
  const response = await fetch("/api/calendar/agenda", {
    method: "POST",
    mode: "same-origin",
    redirect: "error",
    headers: taskApiHeaders(context, { "content-type": "application/json" }),
    body: JSON.stringify(query),
    signal,
  })
  if (!response.ok || signal.aborted || !sameTaskApiContext(context, currentTaskApiContext())) throw new Error(`Task query failed: ${response.status}`)
  const data = await response.json() as {
    tasks?: Array<Record<string, unknown> & { workBlock?: TaskWorkBlock }> | null; total?: number | null; linkedEvents?: LinkedCalendarEvent[] | null
  }
  if (signal.aborted || !sameTaskApiContext(context, currentTaskApiContext())) throw new Error("Calendar context changed")
  if (data.tasks !== null && !Array.isArray(data.tasks)) throw new Error("Invalid task list")

  const items = data.tasks?.map(task => {
    const status = String(task.status ?? "")
    const definition = getStatusDef(status)
    const deferred = task.deferred_at != null ? ` · ${window.mI18n?.get("deferral.title") ?? "Deferred"}` : ""
    const priority = task.priority ? ` · P${String(task.priority)}` : ""
    const isEvent = task.task_kind === "calendar_event"
    const start = task.workBlock?.start ?? (isEvent ? task.start_date : task.due_date)
    const time = typeof start === "string" ? formatTimeInZone(start, timezone) : null
    const label = definition?.label ?? status
    const due = task.workBlock && typeof task.due_date === "string" && calendarDayFromInput(task.due_date, timezone)
    const deadline = due && (window.mI18n?.get("work_block.due") ?? "Due {date}").replace("{date}", due)
    const meta = task.workBlock
      ? [window.mI18n?.get("work_block.scheduled") ?? "Planned", formatTaskWorkBlock(task.workBlock, timezone), deadline, label].filter(Boolean).join(" · ")
      : isEvent || time ? `${time || "All day"} · ${label}` : label
    const icon = isEvent ? "calendar-event" : definition ? mapEntityEmojiToTabler(definition.icon) ?? "checkbox" : "checkbox"
    return { time, row: agendaItem(icon, String(task.title ?? "Untitled task"), `${meta}${priority}${deferred}`, String(task.id)) }
  })
  return { items, rows: items?.map(({ row }) => row), total: data.total ?? items?.length ?? 0, linkedEvents: data.linkedEvents === undefined ? [] : data.linkedEvents }
}

function connectedDayTiming(start: string, date: string, timezone: string): { time: string | null; label: string } {
  const time = formatCalendarEventTime(start, timezone)
  if (!time) return { time: null, label: "All day" }
  const day = calendarEventDay(start, timezone)
  if (!day || day === date) return { time, label: time }
  const startDate = new Date(day + "T00:00:00Z").toLocaleDateString("en-US", { month: "short", day: "numeric", timeZone: "UTC" })
  return { time: "00:00", label: `Continues · Started ${startDate}, ${time}` }
}

async function loadInlineEventPreviews(
  month: HTMLElement, timezone: string, readSources: () => Promise<string[]>, lifetime: AbortSignal,
): Promise<void> {
  const cells = Array.from(month.querySelectorAll<HTMLElement>("[data-inline-date]"))
  const start = cells[0]?.dataset.inlineDate
  const lastDay = cells.at(-1)?.dataset.inlineDate
  if (!start || !lastDay) return

  try {
    const deadline = AbortSignal.any([lifetime, AbortSignal.timeout(10_000)])
    const { events } = await loadCalendarRange(start, shiftCalendarDay(lastDay, 1), timezone, 3, readSources, deadline)
    if (lifetime.aborted) return

    const byDate = new Map<string, CalendarEventRecord[]>()
    for (const event of events) {
      const date = calendarEventDay(event.start, timezone)
      if (!date) continue
      const group = byDate.get(date) ?? []
      group.push(event)
      byDate.set(date, group)
    }

    for (const container of cells) {
      const events = byDate.get(container.dataset.inlineDate ?? "") ?? []
      const items = events.slice(0, 2).map(event => {
        const time = formatCalendarEventTime(event.start, timezone)
        const row = document.createElement("div")
        row.className = "cal-inline-event cal-inline-ha"
        row.title = event.summary
        row.textContent = time ? `${time} ${event.summary}` : event.summary
        return row
      })
      container.replaceChildren(...items)
      if (events.length > items.length) {
        const more = document.createElement("span")
        more.className = "cal-inline-more"
        more.textContent = `+${events.length - items.length} more`
        container.append(more)
      }
    }
  } catch (error) {
    if (!lifetime.aborted) log.warn("Could not load calendar previews", error)
  }
}
