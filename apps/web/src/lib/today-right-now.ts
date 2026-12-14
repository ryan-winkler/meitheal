import { visiblePresence } from "@domains/ha"
import { boardAdministratorExpiry, canReadBoardAggregate, getPersistenceClient, type BoardScope } from "@domains/tasks"
import { calendarToday, formatTimeInZone } from "./date"
import { householdCalendar } from "./household-calendar"

type Schedule = Awaited<ReturnType<typeof householdCalendar>>
type Event = Pick<Schedule["days"][number]["events"][number], "event" | "people" | "title" | "startMs" | "endMs" | "timed">
type Presence = "Home" | "Away" | "Unknown"
const haPerson = /^ha_[a-f0-9]{32}$/

function currentOrUpcoming(event: Event, now: number) {
  return event.event && (event.endMs > now || event.startMs > now)
}

/** Discreet by default. Only return the time blocks on screen, never the source records. */
export function projectRightNow(
  people: Schedule["people"], events: Event[], now: number, timezone: string,
  details = false, presence?: ReadonlyMap<string, Presence>,
) {
  const groups = new Map(people.map(person => [person.id, [] as Event[]]))
  for (const event of events) {
    if (!currentOrUpcoming(event, now)) continue
    // Hide rules have already checked every assignment. Agents have no
    // person column, so group their appointments with unassigned ones.
    if (!event.people.some(id => groups.has(id))) {
      if (!groups.has("")) groups.set("", [])
      groups.get("")!.push(event)
    }
    for (const id of event.people) groups.get(id)?.push(event)
  }
  let truncated = false
  const names = new Map(people.map(person => [person.id, person.name]))
  const rows = Array.from(groups, ([id, items], index) => {
    const current: Event[] = []
    const next: Event[] = []
    for (const event of items) {
      if (event.startMs <= now) current.push(event)
      else {
        if (next.length && event.startMs < next[0]!.startMs) next.length = 0
        if (!next.length || event.startMs === next[0]!.startMs) next.push(event)
      }
    }
    const blocks = (entries: Event[]) => {
      if (entries.length > 3) truncated = true
      return entries.slice(0, 3).map(item => {
        const start = formatTimeInZone(item.startMs, timezone)
        const end = formatTimeInZone(item.endMs, timezone)
        return {
          title: details ? item.title : "Busy",
          time: !item.timed ? "All day" : end && item.endMs > item.startMs ? `${start} – ${end}` : start ?? "",
        }
      })
    }
    return {
      name: id === "" ? "Shared" : details ? names.get(id)! : `Person ${index + 1}`,
      current: blocks(current), next: blocks(next),
      ...(details && presence && haPerson.test(id) ? { presence: presence.get(id) ?? "Unknown" } : {}),
    }
  })
  return { rows, truncated }
}

export type RightNow = ReturnType<typeof projectRightNow>

export async function readRightNow(scope: BoardScope, timezone: string, details = false, presenceSignal?: AbortSignal) {
  const now = new Date()
  const day = calendarToday(timezone, now)
  const calendar = await householdCalendar(scope, day, day, timezone, undefined, event => currentOrUpcoming(event, now.getTime()))
  const presence = details && presenceSignal && scope.principal.kind === "ha_user" && boardAdministratorExpiry(scope)
    ? await visiblePresence(calendar.people, presenceSignal) : undefined
  if (!await canReadBoardAggregate(getPersistenceClient(), scope)) throw new Error("Board access changed")
  const data = projectRightNow(calendar.people, calendar.days[0]!.events, now.getTime(), timezone, details, presence)
  return { rows: data.rows, truncated: data.truncated || calendar.truncated }
}
