import {
  BoardOperationError, getPersistenceClient, readCalDAVApproval, readWorkDestinations, SettingsRepository, validCalendarInterval,
} from "@domains/tasks"
import { getHAConnectionStatus } from "@domains/ha"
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

export const refreshHACalendars = queueRegistration(async () => {
  const db = getPersistenceClient()
  const settings = await new SettingsRepository(db).getByKeys([
    ...CALENDAR_ENTITY_SETTINGS, "calendar_sync_enabled", "calendar_write_back", "calendar_write_ticket_details",
    "calendar_sync_interval_ms", "calendar_sync_mode", "calendar_sync_modes",
  ])
  const raw = settings.calendar_sync_interval_ms ?? 300000
  const saved = typeof raw === "string" && /^\d+$/.test(raw) ? Number(raw) : raw
  // Older releases allowed positive intervals below the current one-minute minimum.
  const interval = validCalendarInterval(saved) ? saved :
    typeof saved === "number" && Number.isFinite(saved) && saved > 0
      ? Math.min(2_147_483_647, Math.max(60_000, Math.trunc(saved)))
      : 300_000
  const enabled = settings.calendar_sync_enabled !== false && settings.calendar_sync_enabled !== "false"
  const selected = enabled && getHAConnectionStatus().connected ? configuredCalendarEntityIds(settings) : []
  const writeBack = settings.calendar_write_back === true || settings.calendar_write_back === "true"
  const details = settings.calendar_write_ticket_details !== false && settings.calendar_write_ticket_details !== "false"
  let modes = settings.calendar_sync_modes
  if (typeof modes === "string") {
    try { modes = JSON.parse(modes) } catch { modes = null }
  }
  const bindings = (await readWorkDestinations(db))?.bindings ?? []
  const configs = bindings.filter(binding => binding.enabled && binding.integration === "calendar" &&
    binding.purpose === "calendar.sync" && selected.includes(binding.sourceId)).map(binding => {
    const entityMode = modes && typeof modes === "object" ? (modes as Record<string, unknown>)[binding.sourceId] : undefined
    const mode = entityMode ?? settings.calendar_sync_mode ?? "bidirectional"
    const syncMode: CalendarSyncMode = isCalendarMode(mode) ? mode : "import"
    return {
      bindingId: binding.id, generation: binding.generation, entityId: binding.sourceId, syncEnabled: true,
      syncMode, writeBack: syncMode !== "import" && writeBack, writeTicketDetails: syncMode !== "import" && details,
      syncIntervalMs: interval,
    }
  })
  await startMultiCalendarSync(configs, { background: true })
})
