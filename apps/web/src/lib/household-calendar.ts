import { randomUUID } from "node:crypto"
import { z } from "zod"
import { getCalendarEntities, listHAUserDirectory } from "@domains/ha"
import {
  boardAdministratorExpiry, boardOperationClient, canReadBoardAggregate, getPersistenceClient,
  IdentityRepository, readCalDAVApproval, SettingsRepository, TaskRepository, type BoardScope,
} from "@domains/tasks"
import { parseCalendarDay } from "./calendar-day"
import { readableCalendarBindings } from "./calendar-read-access"
import { createCalendarTaskFilter } from "./calendar-task-filter"
import { calDAVCollectionId } from "./caldav-collection-id"
import { calendarStartInstant, shiftCalendarDay } from "./date"
import { requestIntegrationBinding } from "./integration-binding-access"

const person = z.string().min(1).max(200)
const rule = z.object({
  owner: z.string().max(200),
  hide: z.string().max(256),
  match: z.string().max(64),
  badge: z.string().max(30),
  banner: z.enum(["", "Birthday", "Holiday", "No school", "Break"]),
})
const plannerSettings = z.object({
  version: z.string().max(64),
  columns: z.array(person).max(24),
  hidden: z.array(person).max(100),
  weather: z.string().max(128).regex(/^(?:weather\.[a-z0-9_]+)?$/),
  rules: z.record(z.string(), rule),
  also: z.record(z.string(), z.array(person).max(24)),
})
type PlannerSettings = z.infer<typeof plannerSettings>
const read = { resource: "task", action: "read" } as const
const manage = { resource: "board", action: "manage" } as const
const key = (scope: BoardScope) => "household-calendar:" + scope.boardId
const emptySettings = (): PlannerSettings => ({
  version: "", columns: [], hidden: [], weather: "", rules: {}, also: {},
})

async function readPlanner(scope: BoardScope) {
  const { rows: [row] } = await boardOperationClient(getPersistenceClient(), scope, read)
    .execute({ sql: "SELECT value FROM app_settings WHERE key = ?", args: [key(scope)] })
  const raw = row ? String(row.value) : null
  // Invalid rules must not accidentally expose a hidden appointment.
  const settings = raw === null ? emptySettings() : plannerSettings.parse(JSON.parse(raw))
  return { raw, settings }
}

async function plannerPeople() {
  const [roster, local] = await Promise.all([
    listHAUserDirectory(),
    new IdentityRepository(getPersistenceClient()).listCustomUsersMinimal(),
  ])
  return [
    ...roster.users.map(user => ({ id: "ha_" + user.id, name: user.name })),
    ...local.filter(user => user.kind !== "agent").map(user => ({ id: String(user.id), name: String(user.name) })),
  ]
}

async function plannerSources(scope: BoardScope) {
  const [calendars, dav] = await Promise.all([
    readableCalendarBindings(scope),
    requestIntegrationBinding(scope, "caldav", "calendar.sync", { entity_id: "configured-caldav" }, read),
  ])
  const labels = new Map([["local", "On this Board"]])
  const bindings = new Map<string, string>()
  const entities = getCalendarEntities()
  for (const binding of calendars ?? []) {
    const name = entities.find(entry => entry.entity_id === binding.sourceId)?.attributes.friendly_name
    labels.set(binding.sourceId, typeof name === "string" ? name : binding.sourceId)
    bindings.set(binding.sourceId, binding.id)
  }
  const approved = new Map<string, string>()
  let base = ""
  if (calendars && dav?.ok) {
    const db = getPersistenceClient()
    const approval = await readCalDAVApproval(db, dav.value.binding)
    const { caldav_url } = await new SettingsRepository(db).getByKeys(["caldav_url"])
    if (approval && typeof caldav_url === "string") {
      bindings.set("caldav", dav.value.binding.id)
      for (const [index, id] of approval.collections.entries()) {
        const label = "CalDAV " + (index + 1)
        approved.set(id, label)
        labels.set(id, label)
      }
      base = caldav_url
    }
  }
  const named = new Set<string>()
  function source({ bindingId, entity, collection, name }: {
    bindingId: string, entity: string | null, collection: string | null, name: string | null,
  }) {
    if (entity) return bindings.get(entity) === bindingId && entity.startsWith("calendar.") ? entity : undefined
    if (!collection?.startsWith("/") || bindings.get("caldav") !== bindingId) return
    try {
      const url = new URL(collection, base)
      if (url.origin !== new URL(base).origin || url.pathname !== collection) return
      const id = calDAVCollectionId(url)
      const label = approved.get(id)
      if (!label) return
      if (name && !named.has(id)) {
        labels.set(id, label + " · " + name.slice(0, 100))
        named.add(id)
      }
      return id
    } catch { return }
  }
  return { labels, source }
}

const form = z.record(z.string(), z.string().max(512))
const command = z.object({
  version: z.string().max(64), task: z.string().min(1).max(200).optional(),
  settings: z.string().max(20_000).optional(), also: z.array(person).max(24).optional(),
}).strict()

export async function savePlanner(scope: BoardScope, input: unknown): Promise<"invalid" | "stale" | "saved"> {
  const parsed = command.safeParse(input)
  if (!parsed.success) return "invalid"
  const { task, version, settings: fields, also } = parsed.data
  const { raw, settings } = await readPlanner(scope)
  if (version !== settings.version) return "stale"
  const people = await plannerPeople()
  const db = getPersistenceClient()
  if (task && also && fields === undefined) {
    if (also.some(id => settings.hidden.includes(id) || !people.some(user => user.id === id))) return "invalid"
    if ((await new TaskRepository(db, scope).findById(task))?.id !== task) return "invalid"
    if (also.length) settings.also[task] = [...new Set(also)]
    else delete settings.also[task]
  } else if (fields && !task && !also) {
    let values: Record<string, string>
    try { values = form.parse(JSON.parse(fields)) } catch { return "invalid" }
    const { labels } = await plannerSources(scope)
    for (const source of labels.keys()) {
      if (!(source + ":owner" in values)) return "stale"
      const entry = rule.safeParse(Object.fromEntries(["owner", "hide", "match", "badge", "banner"]
        .map(name => [name, values[source + ":" + name]?.trim()])))
      if (!entry.success) return "invalid"
      const { owner, match, badge, banner } = entry.data
      if (owner && !people.some(user => user.id === owner)) return "invalid"
      const prior = settings.rules[source]?.owner
      if (prior && !owner && !people.some(user => user.id === prior)) entry.data.owner = prior
      if ((badge || banner) && !match) return "invalid"
      settings.rules[source] = entry.data
    }
    const selected = (list: string[], mode: string) => [
      ...list.filter(id => !people.some(user => user.id === id)),
      ...people.filter(user => values["person:" + user.id] === mode).map(user => user.id),
    ]
    if (people.some(user => !["auto", "show", "hide"].includes(values["person:" + user.id] ?? ""))) return "stale"
    settings.columns = selected(settings.columns, "show")
    settings.hidden = selected(settings.hidden, "hide")
    if (boardAdministratorExpiry(scope)) settings.weather = values.weather?.trim() ?? settings.weather
  } else return "invalid"

  settings.version = randomUUID()
  const encoded = JSON.stringify(settings)
  if (!plannerSettings.safeParse(settings).success || Buffer.byteLength(encoded) > 128_000) return "invalid"
  const writer = boardOperationClient(db, scope, manage, task ? [task] : [])
  const result = await writer.execute(raw === null ? {
    sql: "INSERT OR IGNORE INTO app_settings(key,value,updated_at) VALUES (?,?,?)",
    args: [key(scope), encoded, Date.now()],
  } : {
    sql: "UPDATE app_settings SET value=?,updated_at=? WHERE key=? AND value=?",
    args: [encoded, Date.now(), key(scope), raw],
  })
  return result.rowsAffected === 1 ? "saved" : "stale"
}

interface Item {
  id: string
  title: string
  assignedTo: string | null
  start: string
  end: string | null
  event: boolean
}

export function projectHouseholdItem(item: Item, source: string, timezone: string, settings: PlannerSettings) {
  const rule = settings.rules[source]
  const title = item.title.toLowerCase()
  const contains = (list: string) => list.toLowerCase().split(",").some(word => word.trim() && title.includes(word.trim()))
  const people = [...new Set([item.assignedTo, rule?.owner, ...settings.also[item.id] ?? []]
    .filter((id): id is string => Boolean(id)))]
  if (rule?.hide && contains(rule.hide) || people.some(id => settings.hidden.includes(id))) return
  const matched = rule && contains(rule.match)
  const timed = item.start.length > 10
  const startMs = calendarStartInstant(item.start, timezone)
  const end = item.end && item.end.length === 10 && source === "local" ? shiftCalendarDay(item.end, 1) : item.end
  const endMs = end ? calendarStartInstant(end, timezone)
    : timed ? startMs : calendarStartInstant(shiftCalendarDay(item.start, 1), timezone)
  return {
    id: item.id, title: item.title, start: item.start, end: end ?? null, event: item.event,
    timed, startMs, endMs, people, badge: matched ? rule.badge : "",
    banner: matched && rule.banner ? rule.banner
      : /\bbirthday\b/.test(title) ? "Birthday" : /\bno school\b/.test(title) ? "No school"
      : /\bholidays?\b/.test(title) ? "Holiday" : /\b(?:school|midterm|spring|summer|winter) break\b/.test(title) ? "Break" : "",
  }
}
type Projected = NonNullable<ReturnType<typeof projectHouseholdItem>>

/** One bounded range, one local scan and one expansion of approved saved events.
 * A display assignment never creates a second ticket or changes the provider. */
export async function householdCalendar(
  scope: BoardScope, from: string, through: string, timezone: string, params = new URLSearchParams(),
  include?: (event: Projected) => boolean,
) {
  if (!parseCalendarDay(from) || !parseCalendarDay(through) || through < from || through > shiftCalendarDay(from, 41))
    throw new Error("Choose up to six weeks")
  const db = getPersistenceClient()
  if (!["ha_user", "local_operator"].includes(scope.principal.kind) || !await canReadBoardAggregate(db, scope))
    throw new Error("Household calendar unavailable")
  const [{ settings }, directory, sources] = await Promise.all([readPlanner(scope), plannerPeople(), plannerSources(scope)])
  const filter = createCalendarTaskFilter(params, timezone)
  const repo = new TaskRepository(db, scope)
  const byDay = new Map<string, Projected[]>()
  for (let day = from; day <= through; day = shiftCalendarDay(day, 1)) {
    byDay.set(day, [])
    if (day === through) break
  }
  const visible = new Set(settings.columns)
  let count = 0
  let truncated = false
  function add(day: string, item: Item, source: string) {
    const event = projectHouseholdItem(item, source, timezone, settings)
    if (!event || !Number.isFinite(event.startMs) || (include && !include(event))) return
    if (count++ >= 500) {
      truncated = true
      return
    }
    for (const person of event.people) visible.add(person)
    byDay.get(day)?.push(event)
  }
  await repo.getCalendarTaskCounts(from, through, timezone, {
    matches: filter.matches, includeCompleted: filter.includeCompletedInCounts, onDay: (day, item) => add(day, item, "local"),
  })
  if (filter.showConnectedEvents) await repo.getLinkedCalendarEvents(from, through, timezone, {
    source: sources.source,
    onDay: (day, task, end, assignedTo, source) => add(day, { ...task, end, assignedTo, event: true }, source),
  })
  const days = Array.from(byDay, ([date, events]) => ({
    date, events: events.sort((a, b) => a.startMs - b.startMs || a.title.localeCompare(b.title)),
  }))
  const people = directory.filter(user => visible.has(user.id) && !settings.hidden.includes(user.id))
  return { days, people, truncated, directory, settings, sources: sources.labels }
}
