import { calDAVCollectionId } from "../../lib/caldav-collection-id"
import { shiftCalendarDay } from "../../lib/calendar-day"
import {
  canReadBoardAggregate, boardAdministratorExpiry, getPersistenceClient, readCalDAVApproval, resolveIntegrationScope,
  validateIntegrationScope, type BoardScope, type IntegrationScope, type WorkBinding,
} from "@domains/tasks"
import { discoverCalendars, listCalDAVEvents, resolveCalDAVHref } from "./caldav-client"
import { decodeCalendarSetting } from "./calendar-policy"

/** Never place provider URLs in the client or treat a display name as an identifier. */
export function collectionId(url: string, href: string): string {
  return calDAVCollectionId(resolveCalDAVHref(url, href))
}

/** A provider may return unsupported paths alongside valid calendars. */
export function selectableCollectionId(url: string, href: string): string | null {
  if (!href.trim()) return null
  try {
    return collectionId(url, href)
  } catch {
    return null
  }
}

export async function readCalDAVProfile() {
  const { rows } = await getPersistenceClient().execute(
    "SELECT key,value FROM settings WHERE key IN ('caldav_url','caldav_username','caldav_password_enc') ORDER BY key"
  )
  const saved: Record<string, string> = {}
  for (const row of rows) saved[String(row.key)] = String(row.value)
  const url = decodeCalendarSetting(saved.caldav_url)
  return typeof url === "string" && url && saved.caldav_username && saved.caldav_password_enc
    ? { url, username: saved.caldav_username, encrypted: saved.caldav_password_enc }
    : null
}

export async function listApprovedProfile(context: IntegrationScope) {
  const profile = await readCalDAVProfile()
  if (!profile) throw new Error("Save a CalDAV profile first.")
  const { decryptCalDAVPassword } = await import("../../pages/api/integrations/calendar/caldav-credentials")
  const operationAllowed = async () =>
    (await validateIntegrationScope(context, getPersistenceClient(), { resource: "task", action: "read" })).ok &&
    JSON.stringify(await readCalDAVProfile()) === JSON.stringify(profile)
  const calendars = await discoverCalendars({
    url: profile.url, username: profile.username, password: decryptCalDAVPassword(profile.encrypted),
  }, { operationAllowed })
  if (!await operationAllowed()) throw new Error("CalDAV approval changed.")
  const choices = new Map<string, { name: string, path: string }>()
  const names = new Set<string>()
  const repeatedNames = new Set<string>()
  let unsupportedCollections = 0
  for (const { href, displayName } of calendars) {
    const id = selectableCollectionId(profile.url, href)
    if (!id) {
      unsupportedCollections++
      continue
    }
    if (choices.has(id)) continue
    if (names.has(displayName)) repeatedNames.add(displayName)
    names.add(displayName)
    choices.set(id, { name: displayName, path: resolveCalDAVHref(profile.url, href).pathname })
  }
  return {
    unsupportedCollections,
    collections: Array.from(choices, ([id, { name, path }]) => ({
      id, name: repeatedNames.has(name) ? `${name} · ${path}` : name,
    })),
  }
}

/** A single Plan time request shares discovery across this destination's selected collections. */
export async function openCalDAVBusyReader(scope: BoardScope, binding: WorkBinding, signal: AbortSignal) {
  if (!boardAdministratorExpiry(scope)) throw new Error("Calendar access changed")
  const db = getPersistenceClient()
  const read = { resource: "task", action: "read" } as const
  const access = await resolveIntegrationScope(db, binding.id, binding.generation, read, scope)
  if (!access.ok || access.value.binding.integration !== "caldav" ||
    access.value.binding.sourceId !== "configured-caldav" || access.value.binding.purpose !== "calendar.sync")
    throw new Error("Calendar access changed")
  const approval = await readCalDAVApproval(db, access.value.binding)
  const profile = await readCalDAVProfile()
  if (!approval || !profile) throw new Error("Calendar unavailable")
  const operationAllowed = async () => !signal.aborted &&
    (await validateIntegrationScope(access.value, db, read)).ok && await canReadBoardAggregate(db, scope) &&
    JSON.stringify(await readCalDAVApproval(db, access.value.binding)) === JSON.stringify(approval) &&
    JSON.stringify(await readCalDAVProfile()) === JSON.stringify(profile)
  if (!await operationAllowed()) throw new Error("Calendar access changed")
  const { decryptCalDAVPassword } = await import("../../pages/api/integrations/calendar/caldav-credentials")
  const config = {
    url: profile.url, username: profile.username, password: decryptCalDAVPassword(profile.encrypted, { readOnly: true }),
  }
  const calendars = await discoverCalendars(config, { operationAllowed, signal })
  return async (id: string, start: Date, end: Date) => {
    if (!approval.collections.includes(id) || !await operationAllowed()) throw new Error("Calendar access changed")
    const matches = calendars.filter(calendar => selectableCollectionId(config.url, calendar.href) === id)
    if (matches.length !== 1) throw new Error("Calendar unavailable")
    const result = await listCalDAVEvents(config, matches[0]!.href, start, end, { operationAllowed, signal, busyOnly: true })
    if (!await operationAllowed()) throw new Error("Calendar access changed")
    return {
      verified: result.skippedSeries === 0 && result.unsupportedRules === 0,
      events: result.events.filter(event => !event.transparent).map(event => ({
        start: event.dtstart, end: event.dtend ?? (event.allDay ? shiftCalendarDay(event.dtstart, 1) : ""),
      })),
    }
  }
}
