import { getHAConnection } from "./ha-connection"
import { getEntity, waitForInitialEntityHydration } from "./ha-entities"
import { CalendarFeature, type CalendarEvent } from "./ha-services"

export type CalendarAuthority = () => Promise<boolean>

export async function calendarFeatures(entity: string) {
  await getHAConnection()
  await waitForInitialEntityHydration(2500)
  return Number(getEntity(entity)?.attributes.supported_features) || 0
}

/** The calendar service strips UIDs. Take the first complete subscription frame
 * and always release the listener, even if the acknowledgement arrives late. */
export async function calendarSnapshot(entity: string, start: string, end: string, allowed: CalendarAuthority) {
  const connection = await getHAConnection()
  if (!connection?.connected || !await allowed()) throw new Error("Calendar unavailable")
  let finished = false
  let unsubscribe: (() => Promise<void>) | undefined
  let timer: ReturnType<typeof setTimeout> | undefined
  const stop = () => { void unsubscribe?.().catch(() => {}) }
  try {
    const rows = await new Promise<CalendarEvent[]>((resolve, reject) => {
      timer = setTimeout(() => reject(new Error("Calendar timed out")), 5000)
      void connection.subscribeMessage<{ events?: CalendarEvent[] }>(frame => {
        if (!Array.isArray(frame?.events) || !frame.events.every(event =>
          event && typeof event.start === "string" && typeof event.end === "string" &&
          typeof event.summary === "string" && [event.uid, event.description, event.location, event.recurrence_id, event.rrule]
            .every(value => value == null || typeof value === "string"))) {
          reject(new Error("Incomplete calendar"))
        } else resolve(frame.events)
      }, { type: "calendar/event/subscribe", entity_id: entity, start, end }).then(off => {
        unsubscribe = off
        if (finished) stop()
      }, reject)
    })
    if (!await allowed()) throw new Error("Calendar permission changed")
    return rows
  } finally {
    finished = true
    clearTimeout(timer)
    stop()
  }
}

export class CalendarWriteRefused extends Error {}

export async function writeCalendarEvent(entity: string, allowed: CalendarAuthority, operation:
  | { action: "create", event: CalendarEvent }
  | { action: "update", uid: string, event: CalendarEvent }
  | { action: "delete", uid: string }
) {
  const connection = await getHAConnection().catch(() => null)
  const feature = { create: CalendarFeature.CREATE_EVENT, update: CalendarFeature.UPDATE_EVENT, delete: CalendarFeature.DELETE_EVENT }
  if (!connection?.connected || !(await calendarFeatures(entity).catch(() => 0) & feature[operation.action]) ||
      !await allowed().catch(() => false)) throw new CalendarWriteRefused("Calendar write unavailable")
  const { action } = operation
  const data = action === "delete" ? { uid: operation.uid } : {
    ...action === "update" ? { uid: operation.uid } : {},
    event: {
      dtstart: operation.event.start, dtend: operation.event.end, summary: operation.event.summary,
      description: operation.event.description, location: operation.event.location, rrule: operation.event.rrule,
    },
  }
  let timer: ReturnType<typeof setTimeout> | undefined
  try {
    await Promise.race([
      connection.sendMessagePromise({ type: "calendar/event/" + action, entity_id: entity, ...data }),
      new Promise<never>((_, reject) => { timer = setTimeout(() => reject(new Error("Delivery uncertain")), 10000) })
    ])
  } catch (error) {
    if (error && typeof error === "object" && "code" in error &&
        ["unauthorized", "invalid_format", "unknown_command", "not_found", "not_supported"].includes(String(error.code)))
      throw new CalendarWriteRefused("Calendar declined the request")
    throw error
  } finally { clearTimeout(timer) }
}
