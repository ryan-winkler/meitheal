import {
  BoardOperationError, getPersistenceClient, readCalDAVApproval, readWorkDestinations, SettingsRepository,
} from "@domains/tasks"
import { getHAConnectionStatus } from "@domains/ha"
import { savedCalendarInterval } from "../../lib/calendar-interval"
import { calendarModeForEntity } from "./calendar-policy"
import { readCalDAVProfile } from "./caldav-collections"
import {
  startCalDAVSync, stopRemovedCalDAVSyncs, startMultiCalendarSync, type CalendarSyncMode,
} from "./calendar-bridge"
import { CALENDAR_ENTITY_SETTINGS, configuredCalendarEntityIds } from "./resolve-calendar-entities"

/** Serialize registrations per provider. Provider requests run separately from registration. */
function queueRegistration(refresh: () => Promise<void>) {
  let pending = Promise.resolve()
  return () => {
    pending = pending.then(refresh, refresh)
    return pending
  }
}

export const refreshCalDAV = queueRegistration(async () => {
  const db = getPersistenceClient()
  const profile = await readCalDAVProfile()
  const current = new Map<string, number>()
  if (profile) {
    const destinations = await readWorkDestinations(db)
    if (!destinations) throw new Error("Calendar destinations are unavailable")
    for (const binding of destinations.bindings) {
      if (!binding.enabled || binding.purpose !== "calendar.sync" ||
        binding.integration !== "caldav" || binding.sourceId !== "configured-caldav") continue
      const plan = await readCalDAVApproval(db, binding)
      if (!plan) continue
      try {
        await startCalDAVSync(profile.url, plan.intervalMs, {
          bindingId: binding.id, generation: binding.generation,
        }, plan.collections)
        current.set(binding.id, binding.generation)
      } catch (error) {
        // A retired destination cannot prevent another Board from syncing.
        if (!(error instanceof BoardOperationError) || error.errorCode !== "unavailable") throw error
      }
    }
  }
  // An interrupted settings read does not prove that the unvisited Boards stopped importing.
  stopRemovedCalDAVSyncs(current)
})

export function isCalendarMode(mode: unknown): mode is CalendarSyncMode {
  return mode === "import" || mode === "export" || mode === "bidirectional"
}

export async function readHACalendarPlan() {
  const db = getPersistenceClient()
  const settings = await new SettingsRepository(db).getByKeys([
    ...CALENDAR_ENTITY_SETTINGS, "calendar_sync_enabled", "calendar_write_back", "calendar_write_ticket_details",
    "calendar_sync_interval_ms", "calendar_sync_mode", "calendar_sync_modes",
  ])
  const interval = savedCalendarInterval(settings.calendar_sync_interval_ms)
  const enabled = settings.calendar_sync_enabled !== false && settings.calendar_sync_enabled !== "false"
  const selected = enabled && getHAConnectionStatus().connected ? configuredCalendarEntityIds(settings) : []
  const writeBack = settings.calendar_write_back === true || settings.calendar_write_back === "true"
  const details = settings.calendar_write_ticket_details !== false && settings.calendar_write_ticket_details !== "false"
  const bindings = (await readWorkDestinations(db))?.bindings ?? []
  const configs = bindings.filter(binding => binding.enabled && binding.integration === "calendar" &&
    binding.purpose === "calendar.sync" && selected.includes(binding.sourceId)).flatMap(binding => {
    const syncMode = calendarModeForEntity(settings, binding.sourceId)
    if (!syncMode) return []
    return [{
      bindingId: binding.id, generation: binding.generation, entityId: binding.sourceId, syncEnabled: true,
      syncMode, writeBack: syncMode !== "import" && writeBack, writeTicketDetails: syncMode !== "import" && details,
      syncIntervalMs: interval,
    }]
  })
  const configured = [...CALENDAR_ENTITY_SETTINGS, "calendar_sync_enabled", "calendar_sync_modes", "calendar_sync_mode"]
    .some(key => Object.hasOwn(settings, key))
  return { configured, configs }
}

export const refreshHACalendars = queueRegistration(async () => {
  const { configs } = await readHACalendarPlan()
  await startMultiCalendarSync(configs, { background: true })
})
