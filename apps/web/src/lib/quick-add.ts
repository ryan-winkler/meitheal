/**
 * Shared quick add: one parser for the Dashboard and Today quick add forms.
 *
 * @domain tasks
 * @bounded-context tasks
 * @kcs "shopping:" and "errand:" create one checklist task.
 */
import { createChecklistItem } from "./checklist-items"
import { calendarToday, shiftCalendarDay } from "./calendar-day"
import { parseTaskInput, type ParsedTask } from "./nl-task-parser"
import type { TaskCreatePayload } from "./task-api-client"
import { safeFetch } from "./safe-fetch"

/** Today's calendar day (YYYY-MM-DD) in the household timezone, not in UTC. */
export function householdToday(now = new Date()): string {
  return calendarToday(typeof window !== "undefined" ? window.mSettings?.timezone : undefined, now)
}

/** The household calendar day a whole number of days from today (YYYY-MM-DD). */
export function householdDayFromToday(days: number, now = new Date()): string {
  return shiftCalendarDay(householdToday(now), days)
}

export function parseQuickTask(input: string): ParsedTask {
  if (typeof window !== "undefined" && window.__featureFlags?.nlp_parser === false) {
    return { title: input.trim(), dueDate: null, priority: null, labels: [], assignee: null, hasExtractions: false }
  }
  // The parser reads local calendar fields. Use noon on the household day even when travelling.
  return parseTaskInput(input, new Date(`${householdToday()}T12:00:00`))
}

const CHECKLIST_LISTS = [
  { pattern: /^shopping:\s*(.+)/i, title: "Shopping", label: "shopping", taskKind: "shopping_item" as const },
  { pattern: /^errand:\s*(.+)/i, title: "Errands", label: "errands", taskKind: "checklist" as const },
] as const

function parseShoppingToken(raw: string): { name: string; qty: number } {
  const leading = raw.match(/^(\d+)\s*[x×]\s+(.+)$/i)
  if (leading) {
    const qty = Math.min(999, Math.max(1, Number(leading[1])))
    return { name: leading[2]!.trim(), qty }
  }
  const trailing = raw.match(/^(.+?)\s*(?:\((\d+)\)|[x×]\s*(\d+))$/i)
  if (trailing) {
    const qty = Math.min(999, Math.max(1, Number(trailing[2] ?? trailing[3])))
    return { name: trailing[1]!.trim(), qty }
  }
  return { name: raw, qty: 1 }
}

export interface QuickAddUserCandidate {
  id: string
  name?: string | null
  displayName?: string | null
  username?: string | null
}

/**
 * Resolve a raw Quick Add @mention handle against accessible household users.
 * Returns null if no user matches so task creation never submits an invalid assignee ID.
 */
export function resolveQuickAddAssignee(
  rawAssignee: string | null | undefined,
  users: readonly QuickAddUserCandidate[],
): { matchedId: string | null; displayName: string | null } {
  const needle = typeof rawAssignee === "string" ? rawAssignee.trim().replace(/^@+/, "").toLowerCase() : ""
  if (!needle || users.length === 0) return { matchedId: null, displayName: null }

  const normalized = users
    .filter((u): u is QuickAddUserCandidate => Boolean(u && typeof u.id === "string" && u.id.trim()))
    .map(user => ({
      id: user.id.trim(),
      label: String(user.displayName || user.name || user.username || user.id).trim(),
      keys: [user.id, user.username, user.name, user.displayName]
        .filter((v): v is string => typeof v === "string" && v.trim().length > 0)
        .map(v => v.trim().toLowerCase()),
    }))

  for (const matches of [
    (key: string) => key === needle,
    (key: string) => key.split(/[\s._-]+/).includes(needle),
    (key: string) => key.startsWith(needle),
  ]) {
    const candidates = normalized.filter(user => user.keys.some(matches))
    if (candidates.length > 1) break
    const match = candidates[0]
    if (match) return { matchedId: match.id, displayName: match.label }
  }
  return { matchedId: null, displayName: null }
}

// Never reuse another Board's directory after an Astro navigation.
export async function fetchQuickAddUsers(signal?: AbortSignal): Promise<QuickAddUserCandidate[]> {
  try {
    const deadline = AbortSignal.timeout(4000)
    const res = await safeFetch("/api/users", { cache: "no-store", signal: signal ? AbortSignal.any([signal, deadline]) : deadline })
    if (!res.ok) return []
    const data = await res.json() as { users?: QuickAddUserCandidate[] }
    return Array.isArray(data?.users) ? data.users : []
  } catch {
    return []
  }
}

export interface QuickAddPayloadOptions {
  /** Preserve unresolved handles as text when checking the directory. */
  users?: readonly QuickAddUserCandidate[]
}

/** Parse once for the form and direct save. Allocate checklist IDs only when saving. */
export function quickAddDraft(text: string, users?: readonly QuickAddUserCandidate[]) {
  const parsed = parseQuickTask(text)
  const { matchedId } = resolveQuickAddAssignee(parsed.assignee, users ?? [])
  const unresolvedAssignee = users && !matchedId ? parsed.assignee : null
  const source = parsed.title || text.trim()
  const list = CHECKLIST_LISTS.find(entry => entry.pattern.test(source))
  const items = list && source.replace(list.pattern, "$1").split(",").map(item => item.trim()).filter(Boolean)
  const title = list?.title ?? source
  const options = {
    title: unresolvedAssignee && title !== text.trim() ? `${title} @${unresolvedAssignee}` : title,
    dueDate: parsed.dueDate ?? undefined,
    priority: parsed.priority ?? undefined,
    assignedTo: users ? matchedId ?? (unresolvedAssignee ? "" : undefined) : parsed.assignee ?? undefined,
    labels: list ? [...new Set([...parsed.labels, list.label])] : parsed.labels,
    shoppingItems: list?.taskKind === "shopping_item" ? items?.map(parseShoppingToken) : undefined,
    checklistItems: list?.taskKind === "checklist" ? items : undefined,
  }
  return { parsed, kind: list?.taskKind, options, unresolvedAssignee }
}

/** Build the create payload for quick add text. defaultDueDate applies only when the text names no date. */
export function quickAddPayload(
  text: string,
  defaultDueDate: string | null = null,
  options?: QuickAddPayloadOptions,
): { payload: TaskCreatePayload; parsed: ParsedTask; unresolvedAssignee: string | null } {
  const { parsed, kind, options: draft, unresolvedAssignee } = quickAddDraft(text, options?.users)
  const payload: TaskCreatePayload = { title: draft.title }
  const dueDate = draft.dueDate ?? defaultDueDate
  if (dueDate) payload.due_date = dueDate
  if (draft.priority) payload.priority = draft.priority
  if (draft.labels.length) payload.labels = JSON.stringify(draft.labels)
  if (draft.assignedTo) payload.assigned_to = draft.assignedTo
  if (kind) payload.task_kind = kind
  if (draft.shoppingItems) {
    const items = draft.shoppingItems.map(item => ({ ...item, unit: "pcs", category: "" }))
    payload.custom_fields = JSON.stringify({ items })
    payload.checklists = JSON.stringify(items.map(item =>
      createChecklistItem(item.qty > 1 ? `${item.qty}× ${item.name}` : item.name)))
  } else if (draft.checklistItems) {
    payload.checklists = JSON.stringify(draft.checklistItems.map(createChecklistItem))
  }
  return { payload, parsed, unresolvedAssignee }
}

export function formatQuickAddPreviewText(text: string, users: readonly QuickAddUserCandidate[], labels?: DOMStringMap): string {
  const parsed = parseQuickTask(text)
  const { displayName } = resolveQuickAddAssignee(parsed.assignee, users)
  return [
    parsed.dueDate && `${labels?.due ?? "Due"} ${parsed.dueDate}`,
    parsed.priority && `P${parsed.priority}`,
    ...parsed.labels.map(l => `#${l}`),
    parsed.assignee && (displayName ? `@${displayName}` : `@${parsed.assignee} (${labels?.unassigned ?? "unassigned"})`),
  ].filter(Boolean).join(" · ")
}
