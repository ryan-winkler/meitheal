import { currentTaskApiContext, taskApiHeaders } from "@lib/task-api"
import { sameTaskApiContext } from "@lib/task-api-client"

type Slot = { title: string, start: string, end: string }
type Review = {
  choices?: { id: string, name: string }[]
  unavailable?: boolean
  version?: string
  detachVersion?: string
  canSeparate?: boolean
  message?: string
  local?: Slot
  remote?: Slot
  base?: Slot
  merged?: Slot
  proposed?: Slot
  conflicts?: string[]
  rule?: string
  actions?: string[]
  uncertain?: boolean
  dates?: string[]
  moved?: Record<string, string>
  decision?: { retired?: boolean, from?: string, omitted?: string[], separate?: boolean }
}

const actions: Record<string, string> = {
  create: "Create linked event", merge: "Apply combined changes", pull: "Use calendar version",
  push: "Use saved task version", delete: "Delete from calendar", unlink: "Disconnect only",
  retire: "Retire all dates here", omit: "Skip selected date", future: "Retire this and later dates",
  restore: "Restore dates", separate: "Keep events separate",
}

function date(value: string) {
  return value.length === 10 ? value : new Date(value).toLocaleString(undefined, { dateStyle: "medium", timeStyle: "short" })
}

export function startCalendarReview(panel: HTMLDetailsElement, task: string, isCurrent: () => boolean, refresh: () => void) {
  const box = panel.querySelector<HTMLElement>("[data-review]")!
  const context = currentTaskApiContext()
  if (!context) return
  const abort = new AbortController()
  let target = ""
  const active = () => panel.open && isCurrent() && !abort.signal.aborted && sameTaskApiContext(context, currentTaskApiContext())
  function add<K extends keyof HTMLElementTagNameMap>(tag: K, text: string, className = "") {
    const node = document.createElement(tag)
    node.textContent = text
    node.className = className
    box.append(node)
    return node
  }
  function button(label: string, run: () => void, danger = false) {
    const node = add("button", label, "btn btn-sm min-h-11 " + (danger ? "btn-danger" : "btn-secondary"))
    node.type = "button"
    node.addEventListener("click", run, { signal: abort.signal })
    return node
  }
  async function send(command: object) {
    if (!active()) throw new Error()
    const response = await fetch("/api/calendar/review", {
      method: "POST", headers: taskApiHeaders(context!, { "content-type": "application/json" }),
      body: JSON.stringify({ task, ...target && { target }, ...command }), signal: abort.signal,
    })
    const data = await response.json()
    if (!response.ok) throw new Error(data.detail ?? data.error ?? "Check your calendar and refresh.")
    return data
  }
  async function show(action?: string, version?: string, selected?: string) {
    if (!active()) return
    box.textContent = action ? "Saving…" : "Checking calendars…"
    try {
      if (action) {
        const receipt = await send({ action, version, date: selected })
        if (receipt.changed !== true) throw new Error(receipt.message || "Refresh before trying again.")
      }
      if (action === "pull" || action === "merge" || action === "push") {
        if (active()) { panel.open = false; refresh() }
        return
      }
      const data: Review = await send({})
      if (!active()) return
      box.replaceChildren()
      if (data.choices) {
        add("p", data.choices.length ? "Choose a calendar to review saved changes." : "No approved calendar is available for this task.")
        if (data.unavailable) add("p", "One calendar is unavailable. Check the connection in Settings.")
        for (const item of data.choices) button(item.name, () => { target = item.id; void show() })
        return
      }
      button("All calendars", () => { target = ""; void show() })
      button("Refresh", () => void show())
      if (data.message) add("p", data.message)
      const slot = (caption: string, item?: Slot) => {
        if (!item) return
        const short = item.start.length === 10
        const end = short ? new Date(Date.parse(item.end) - 86400000).toISOString().slice(0, 10) : item.end
        add("strong", caption)
        add("p", item.title + " · " + date(item.start) + (item.start !== end ? " – " + date(end) : "") + (short ? " · All day" : ""))
      }
      slot("Last shared", data.base)
      slot("Saved task", data.local)
      slot("Calendar", data.remote)
      slot("Unconfirmed change", data.proposed)
      if (data.rule) add("p", "Entire series · " + data.rule)
      if (data.conflicts?.length) add("p", "Both copies changed the " + data.conflicts.join(" and ") + ". Choose which version of those fields to keep. Other edits will be combined.")
      if (data.actions?.includes("merge")) slot("Combined", data.merged)
      let select: HTMLSelectElement | undefined
      if (data.dates?.length) {
        const { retired, omitted, from, separate } = data.decision ?? {}
        if (data.uncertain) add("p", "Home Assistant supplied no stable ID. Check whether these dates belong together.")
        if (retired) add("p", "Retired on this Board.")
        if (separate) add("p", "The next sync treats these dates as separate appointments.")
        if (from) add("p", "Retired from " + date(from))
        if (omitted?.length) add("p", "Skipped · " + omitted.map(date).join(", "))
        data.actions = retired ? [] : ["retire"]
        if (!retired && !separate && data.dates.length > 1) {
          select = add("select", "", "form-select")
          select.setAttribute("aria-label", "Occurrence")
          for (const value of data.dates) {
            const moved = data.moved?.[value]
            select.add(new Option(moved ? date(moved) + " (originally " + date(value) + ")" : date(value), value))
          }
          data.actions.unshift("omit", "future")
          if (data.canSeparate) data.actions.push("separate")
        }
        if (retired || from || omitted) data.actions.push("restore")
      }
      for (const id of data.actions ?? []) {
        const label = actions[id]
        if (!label) continue
        button(label, () => {
          const chosen = select?.value
          const caution = id === "delete" ? "The original event" + (data.rule ? " and every occurrence" : "") + " will be deleted from the calendar. The task stays here."
            : id === "unlink" ? "Keep both copies and stop sharing changes. This cannot be undone."
            : id === "separate" ? "The first date stays on this ticket. Other dates become separate tasks at the next sync."
            : "Apply this change to the saved appointment" + (data.rule ? " and its entire series" : "") + "?"
          box.replaceChildren()
          add("strong", label + (chosen && ["omit", "future"].includes(id) ? " · " + date(data.moved?.[chosen] ?? chosen) : ""))
          add("p", caution)
          if (id === "create") slot("Share with this calendar", data.local)
          button("Cancel", () => void show()).focus()
          button("Confirm", () => void show(id, id === "unlink" ? data.detachVersion ?? data.version : data.version, chosen), id === "delete")
        }, id === "delete")
      }
    } catch (error) {
      if (!active()) return
      box.textContent = error instanceof Error && error.message || "Check the original calendar."
      if (target) button("All calendars", () => { target = ""; void show() })
      button("Refresh", () => void show())
    }
  }
  void show()
  return () => { abort.abort(); box.replaceChildren() }
}
