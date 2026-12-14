import { isWorkBlockEligible, parseTaskWorkBlock, WORK_BLOCK_MAX_MINUTES, type TaskWorkBlock } from "@domains/tasks/task-work-block"
import { calendarDayFromInput, calendarToday, formatTimeInZone, shiftCalendarDay, householdTimeCandidates, resolveTimezone, timezoneOffsetAt } from "./date"
import { pageLifecycle } from "./page-lifecycle"
import { safeFetch } from "./safe-fetch"
import { currentTaskApiContext, taskApiHeaders, type TaskApiContext } from "./task-api"
import { sameTaskApiContext } from "./task-api-client"
import { showToast } from "./toast"
import { formatTaskWorkBlock } from "./work-block-display"

interface WorkBlockTask {
  title: string
  status: string
  task_version: number
  id: string
  board_id: string
  actions: string[]
  due_date?: string | null
  task_kind?: string | null
  deferred_at?: number | null
  effort_minutes?: number | null
  time_block_start: string | null
  time_block_end: string | null
}

interface ConflictResult {
  timezone: string
  context: string
  overlaps: (TaskWorkBlock & { kind: "calendar" | "task" })[]
  allDay: TaskWorkBlock[]
  coverage: { complete: boolean, localChecked: boolean, configured: number | null, checked: number, failed: number, skipped: number }
}

const FOCUS_KEY = "meitheal:work-block-focus"
const msg = (key: string) => window.mI18n?.get(`work_block.${key}`) ?? key

function restoreTodayFocus() {
  const section = document.getElementById("today-work")
  if (!section) return
  try {
    const raw = sessionStorage.getItem(FOCUS_KEY)
    if (!raw) return
    sessionStorage.removeItem(FOCUS_KEY)
    const { id, board, actor, saved } = JSON.parse(raw)
    const context = currentTaskApiContext()
    if (!context || context.boardId !== board || context.actorKey !== actor) return
    const trigger = Array.from(document.querySelectorAll<HTMLElement>("[data-work-block-task]"))
      .find(element => element.dataset.workBlockTask === id && element.getClientRects().length > 0)
    if (trigger) trigger.focus()
    else {
      section.tabIndex = -1
      section.focus()
    }
    if (saved !== undefined) showToast(msg(saved ? "confirmed" : "cleared"))
  } catch { /* browser storage may be unavailable */ }
}

pageLifecycle.onPageLoad(signal => {
  const dialog = document.querySelector<HTMLDialogElement>("#work-block-dialog")
  if (!dialog || dialog.dataset.ready) return
  dialog.dataset.ready = "true"
  signal.addEventListener("abort", () => { delete dialog.dataset.ready }, { once: true })
  const get = <T extends HTMLElement>(name: string) => dialog.querySelector<T>(`#work-block-${name}`)!
  const form = get<HTMLFormElement>("form")
  const fields = get<HTMLFieldSetElement>("fields")
  const start = get<HTMLInputElement>("start")
  const minutes = get<HTMLInputElement>("minutes")
  const offset = get<HTMLSelectElement>("offset")
  const offsetField = get("offset-field")
  const reload = get<HTMLButtonElement>("reload")
  const clear = get<HTMLButtonElement>("clear")
  const close = get<HTMLButtonElement>("close")
  const check = get<HTMLButtonElement>("check")
  const save = get<HTMLButtonElement>("save")
  const status = get("status")
  const results = get("results")
  const current = get("current")
  let timezone = resolveTimezone(window.mSettings?.timezone)
  get("zone").textContent = timezone
  const locale = window.mI18n?.locale === "ga" ? "ga-IE" : "en-IE"
  type Session = {
    id: string, opener: HTMLElement, lifetime: AbortController, context: TaskApiContext,
    before?: WorkBlockTask, refresh?: boolean
  }
  let session: Session | undefined
  let task: WorkBlockTask | null = null
  let report: AbortController | undefined
  let checked: (TaskWorkBlock & { context: string }) | undefined
  let saving = false
  let refreshAfterDetail = false

  function controls() {
    fields.disabled = saving || !task
    check.disabled = fields.disabled || Boolean(report)
    check.hidden = !reload.hidden
    check.classList.toggle("btn-secondary", !!checked)
    check.classList.toggle("btn-primary", !checked)
    check.textContent = msg(checked ? "retry" : "check")
    save.hidden = !checked
    save.disabled = fields.disabled || !checked
    clear.disabled = fields.disabled
    close.disabled = saving
    reload.disabled = saving
  }

  function resetReport() {
    report?.abort()
    report = undefined
    checked = undefined
    status.textContent = ""
    results.replaceChildren()
    controls()
  }

  function changedContext(next = timezone) {
    resetReport()
    const changedZone = next !== timezone
    timezone = next
    get("zone").textContent = timezone
    offsetField.hidden = true
    status.textContent = msg(changedZone ? "zone_changed" : "context_changed")
  }

  function localDateTime(value: string | number) {
    return `${calendarToday(timezone, new Date(value))}T${formatTimeInZone(value, timezone)}`
  }

  function intervalLabel(block: TaskWorkBlock) {
    return formatTaskWorkBlock(block, timezone, locale, true)
  }

  function live(active: Session) {
    if (session !== active || !dialog?.open || signal.aborted || active.lifetime.signal.aborted) return false
    if (sameTaskApiContext(active.context, currentTaskApiContext())) return true
    dialog?.close()
    return false
  }

  function unavailable() {
    task = null
    get("task").textContent = get("due").textContent = current.textContent = ""
    form.reset()
    reload.hidden = clear.hidden = offsetField.hidden = true
    resetReport()
    status.textContent = msg("unavailable")
  }

  async function send<T>(active: Session, method: "GET" | "POST" | "PUT", body?: unknown, attempt?: AbortSignal): Promise<T | null> {
    if (!live(active)) return null
    const suffix = method === "GET" ? "?workBlockRead=1" : method === "POST" ? "/work-block-conflicts" : ""
    const reply = await safeFetch(`/api/tasks/${encodeURIComponent(active.id)}${suffix}`, {
      method,
      redirect: "error",
      timeoutMs: 12_000,
      headers: taskApiHeaders(active.context, { "Content-Type": "application/json", "X-Meitheal-Local-Conflict": "1" }),
      cache: "no-store",
      ...(body ? { body: JSON.stringify(body) } : {}),
      signal: AbortSignal.any([signal, active.lifetime.signal, attempt ?? signal, AbortSignal.timeout(12_000)]),
    })
    if (!live(active) || attempt?.aborted) return null
    if ([401, 403, 404].includes(reply.status)) {
      unavailable()
      return null
    }
    const data = await reply.json()
    if (!live(active) || attempt?.aborted) return null
    if (reply.status === 409) {
      if (data.code === "TASK_WORK_BLOCK_CONTEXT_CHANGED") changedContext(data.timezone)
      else if (method === "PUT") requireReload("stale")
      else unavailable()
      return null
    }
    if (!reply.ok || !data) throw new Error("Unconfirmed task operation")
    return data
  }

  function requireReload(reason: string) {
    task = null
    reload.hidden = false
    resetReport()
    status.textContent = msg(reason)
  }

  function publish(active: Session, updated: WorkBlockTask, previousVersion?: number, saved?: boolean) {
    const today = Boolean(document.getElementById("today-work"))
    const detail = active.opener.id === "td-work-block"
    if (today) {
      try {
        sessionStorage.setItem(FOCUS_KEY, JSON.stringify({
          id: active.id, board: active.context.boardId, actor: active.context.actorKey, saved,
        }))
      } catch { /* Focus restoration is optional when storage is disabled. */ }
      refreshAfterDetail = detail
    }
    active.refresh = today && !detail
    document.dispatchEvent(new CustomEvent("meitheal:work-block-current", { detail: { task: updated, previousVersion } }))
  }

  async function load(initial: boolean) {
    const active = session
    if (!active) return
    task = null
    reload.hidden = true
    clear.hidden = true
    current.hidden = true
    resetReport()
    status.textContent = msg("loading")
    try {
      const data = await send<WorkBlockTask>(active, "GET")
      if (!data || !live(active)) return
      if (data.id !== active.id || data.board_id !== active.context.boardId || !data.actions?.includes("edit") ||
          !Number.isSafeInteger(data.task_version) || !isWorkBlockEligible(data)) return unavailable()
      get("task").textContent = data.title
      const due = calendarDayFromInput(data.due_date, timezone)
      get("due").textContent = due ? msg("due").replace("{date}", due) : ""
      task = data
      const before = active.before
      if (before && before.task_version !== data.task_version) {
        // Only rebase the Inspector if both detail reads agree outside the planned interval.
        const fields = (row: WorkBlockTask) => JSON.stringify({
          ...row, updated_at: null, task_version: null, time_block_start: null, time_block_end: null,
        })
        publish(active, data, fields(before) === fields(data) ? before.task_version : undefined)
      }
      const saved = parseTaskWorkBlock(data.time_block_start, data.time_block_end)
      clear.hidden = data.time_block_start == null && data.time_block_end == null
      current.hidden = clear.hidden
      current.textContent = saved ? msg("current").replace("{time}", intervalLabel(saved)) : msg("legacy")
      if (initial) {
        start.value = localDateTime(saved?.start ?? Math.ceil(Date.now() / 900_000) * 900_000)
        const estimate = Number(data.effort_minutes)
        minutes.value = String(saved ? Math.round((Date.parse(saved.end) - Date.parse(saved.start)) / 60_000)
          : Number.isInteger(estimate) && estimate > 0 && estimate <= WORK_BLOCK_MAX_MINUTES ? estimate : 30)
        offsetField.hidden = true
        offset.value = ""
      }
      status.textContent = ""
    } catch {
      if (live(active)) requireReload("load_failed")
    } finally {
      if (session === active) controls()
    }
  }

  function proposedBlock(): TaskWorkBlock | null {
    const choices = householdTimeCandidates(start.value, timezone)
    if (!choices.length) {
      status.textContent = msg("invalid_time")
      start.focus()
      return null
    }
    if (choices.length > 1) {
      if (offsetField.hidden) {
        offset.replaceChildren(new Option(msg("choose_offset"), ""), ...choices.map(instant => {
          const offsetMinutes = timezoneOffsetAt(instant, timezone) / 60_000
          const absolute = Math.abs(offsetMinutes)
          const clock = [Math.floor(absolute / 60), Math.floor(absolute % 60)].map(part => String(part).padStart(2, "0")).join(":")
          return new Option(`UTC${offsetMinutes < 0 ? "−" : "+"}${clock}`, String(instant))
        }))
        offsetField.hidden = false
      }
      if (!offset.value) {
        status.textContent = msg("ambiguous_time")
        offset.focus()
        return null
      }
    }
    const instant = choices.length === 1 ? choices[0]! : Number(offset.value)
    const duration = minutes.valueAsNumber
    if (!choices.includes(instant) || !Number.isInteger(duration) || duration < 1 || duration > WORK_BLOCK_MAX_MINUTES) return null
    return parseTaskWorkBlock(new Date(instant).toISOString(), new Date(instant + duration * 60_000).toISOString())
  }

  function renderConflicts(data: ConflictResult, block: TaskWorkBlock) {
    const rows: HTMLElement[] = []
    const add = (text: string) => {
      const row = document.createElement("li")
      row.dir = "auto"
      row.textContent = text
      rows.push(row)
    }
    add(msg("preview").replace("{time}", intervalLabel(block)))
    for (const item of data.overlaps) add(`${msg(item.kind)} · ${intervalLabel(item)}`)
    for (const item of data.allDay) {
      const through = shiftCalendarDay(item.end, -1)
      add(`${msg("all_day")} · ${item.start}${through > item.start ? " – " + through : ""}`)
    }
    const { coverage } = data
    if (!coverage.localChecked) add(msg("local_unavailable"))
    if (coverage.configured === null) add(msg("calendar_unavailable"))
    else if (coverage.configured === 0) add(msg("no_calendars"))
    else add(msg("coverage").replace("{checked}", String(coverage.checked)).replace("{total}", String(coverage.configured)))
    add(msg("checked").replace("{time}", formatTimeInZone(Date.now(), timezone)!))
    results.replaceChildren(...rows)
    status.textContent = [data.overlaps.length ? msg("has_overlaps") : coverage.complete ? msg("no_overlaps") : "",
      coverage.complete ? "" : msg("partial")].filter(Boolean).join(" ")
    save.textContent = msg(!coverage.complete ? "save_partial" : data.overlaps.length ? "save_anyway" : "save")
  }

  async function checkOverlap() {
    const active = session
    if (!active || !task || saving || report || !live(active)) return
    resetReport()
    const block = proposedBlock()
    if (!block) return
    const attempt = new AbortController()
    report = attempt
    status.textContent = msg("checking")
    controls()
    try {
      const data = await send<ConflictResult>(active, "POST", block, attempt.signal)
      if (!data || attempt.signal.aborted || !live(active)) return
      if (data.timezone !== timezone) return changedContext(data.timezone)
      if (!data.context) throw new Error("Missing check")
      renderConflicts(data, block)
      checked = { ...block, context: data.context }
    } catch {
      if (!attempt.signal.aborted && live(active)) status.textContent = msg("check_failed")
    } finally {
      if (report === attempt) report = undefined
      if (live(active)) {
        controls()
        if (checked) save.focus()
      }
    }
  }

  async function store(block: typeof checked | null) {
    const active = session
    if (!active || !task || saving || block === undefined) return
    if (!block) resetReport()
    saving = true
    status.textContent = msg("saving")
    controls()
    try {
      active.before = task
      const previousVersion = task.task_version
      const times = { time_block_start: block?.start ?? null, time_block_end: block?.end ?? null }
      const updated = await send<WorkBlockTask>(active, "PUT", {
        ...times, updated_at: previousVersion,
        ...(block && { work_block_timezone: timezone, work_block_context: block.context }),
      })
      if (!updated || !live(active)) return
      if (updated.id !== active.id || updated.board_id !== active.context.boardId ||
          !Number.isSafeInteger(updated.task_version) || updated.time_block_start !== times.time_block_start ||
          updated.time_block_end !== times.time_block_end) return requireReload("save_failed")
      publish(active, updated, previousVersion, !!block)
      dialog?.close()
      if (!active.refresh) showToast(block ? msg("saved").replace("{time}", intervalLabel(block)) : msg("cleared"))
    } catch {
      if (live(active)) requireReload("save_failed")
    } finally {
      saving = false
      if (session === active) {
        controls()
        if (!task && !reload.hidden) reload.focus()
      }
    }
  }

  document.addEventListener("click", event => {
    const opener = (event.target as Element).closest<HTMLElement>("[data-work-block-task]")
    const id = opener?.dataset.workBlockTask
    const context = currentTaskApiContext()
    // Keep the task in one path segment, including for imported task keys.
    if (!id || !/^[a-zA-Z0-9_:-][a-zA-Z0-9_.:-]*$/.test(id) || !opener || !context || dialog.open) return
    session?.lifetime.abort()
    session = { id, opener, context, lifetime: new AbortController() }
    get("task").textContent = get("due").textContent = ""
    form.reset()
    offsetField.hidden = true
    dialog.showModal()
    void load(true)
  }, { signal })
  form.addEventListener("input", event => {
    if (event.target === start) offsetField.hidden = true
    resetReport()
  }, { signal })
  form.addEventListener("submit", event => {
    event.preventDefault()
    if (event.submitter === save && checked) void store(checked)
    else void checkOverlap()
  }, { signal })
  clear.addEventListener("click", () => void store(null), { signal })
  reload.addEventListener("click", () => void load(!start.value), { signal })
  close.addEventListener("click", () => dialog.close(), { signal })
  dialog.addEventListener("cancel", event => { if (saving) event.preventDefault() }, { signal })
  dialog.addEventListener("close", () => {
    if (dialog.open) return
    const refresh = session && sameTaskApiContext(session.context, currentTaskApiContext()) ? session.refresh : undefined
    session?.lifetime.abort()
    session?.opener.focus()
    session = undefined
    unavailable()
    // Keep the draft open during recovery, including when Today must reload.
    if (refresh !== undefined) document.dispatchEvent(new CustomEvent("meitheal:tasks-changed", {
      detail: { action: "work-block", dataOnly: !refresh },
    }))
  }, { signal })
  for (const type of ["meitheal:board-hidden", "meitheal:board-revoked"]) {
    document.addEventListener(type, () => {
      // A verified return can resume the same inspector after a pause.
      if (type === "meitheal:board-revoked") refreshAfterDetail = false
      if (session) session.refresh = undefined
      if (dialog.open) dialog.close()
    }, { signal })
  }
  document.addEventListener("meitheal:task-detail-closed", () => {
    if (session?.opener.id === "td-work-block") dialog.close()
    if (!refreshAfterDetail) return
    refreshAfterDetail = false
    function refreshToday() {
      if (location.pathname.endsWith("/today")) {
        document.dispatchEvent(new CustomEvent("meitheal:tasks-changed", { detail: { action: "work-block" } }))
      }
    }
    if (location.pathname.endsWith("/today")) refreshToday()
    else window.addEventListener("popstate", refreshToday, { once: true, signal })
  }, { signal })
  restoreTodayFocus()
})
