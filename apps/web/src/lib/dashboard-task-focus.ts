import { currentTaskApiContext } from "./task-api"

/** A task can appear in both widgets. Restore only within the original widget. */
export function dashboardTaskFocus(previous: Element | null): HTMLElement | null {
  if (!(previous instanceof HTMLAnchorElement) || !previous.dataset.dashboardTask) return null
  if (new URL(previous.href).searchParams.get("board_id") !== currentTaskApiContext()?.boardId) return null
  const visible = (el: HTMLElement | null) =>
    el && el.getClientRects().length && !el.closest("[hidden], [inert], .filtered-out, :disabled") ? el : null
  const row = visible(document.getElementById(previous.id))
  if (row) return row
  if (previous.dataset.dashboardTask === "queue") {
    const filter = visible(document.getElementById("my-open-user-filter"))
    if (filter) return filter
  } else {
    const rows = Array.from(document.querySelectorAll<HTMLElement>("#dashboard-favorites [data-dashboard-task]")).filter(visible)
    const next = rows[Math.min(Number(previous.dataset.dashboardPosition), rows.length - 1)]
    if (next) return next
  }
  return visible(document.getElementById("dashboard-bar-switcher-btn"))
    ?? visible(document.querySelector<HTMLElement>("#dashboard-empty [data-dashboard-edit]"))
    ?? visible(document.querySelector<HTMLElement>(".dashboard-edit-button"))
}
