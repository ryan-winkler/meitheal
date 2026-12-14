import type { APIContext } from "astro"
import { visibleCalendarDates, CALENDAR_ENTITY_SETTINGS, calendarModeForEntity, configuredCalendarEntityIds } from "@domains/calendar"
import { CalendarFeature, getCalendarEntityFeatures, listCalendarEvents } from "@domains/ha"
import {
  canReadBoardAggregate, getPersistenceClient, SettingsRepository, validateIntegrationScope, type BoardScope, type WorkBinding,
} from "@domains/tasks"
import { apiError, apiJson } from "./api-response"
import { currentSettingsAccess } from "./current-settings-access"
import { requestIntegrationBinding } from "./integration-binding-access"

const read = { resource: "task", action: "read" } as const

/** Discovery of HA entities in Settings does not authorize reading events from them. */
async function selectedImports() {
  const settings = await new SettingsRepository(getPersistenceClient()).getByKeys([
    ...CALENDAR_ENTITY_SETTINGS, "calendar_sync_enabled", "calendar_sync_mode", "calendar_sync_modes",
  ])
  if (settings.calendar_sync_enabled === false || settings.calendar_sync_enabled === "false") return []
  return configuredCalendarEntityIds(settings).filter(id => {
    const mode = calendarModeForEntity(settings, id)
    return mode === "import" || mode === "bidirectional"
  })
}

function canUseFeed(scope: BoardScope) {
  return scope.principal.kind === "ha_user" || scope.principal.kind === "local_operator"
}

export async function readableCalendarBindings(scope: BoardScope): Promise<WorkBinding[] | null> {
  if (!canUseFeed(scope) || !await canReadBoardAggregate(getPersistenceClient(), scope)) return null
  const allowed: WorkBinding[] = []
  for (const entityId of await selectedImports()) {
    const approved = await requestIntegrationBinding(scope, "calendar", "calendar.sync", { entity_id: entityId }, read)
    if (approved?.ok) allowed.push(approved.value.binding)
  }
  return allowed
}

export async function calendarReadGuard(scope: BoardScope, entityId: string, signal: AbortSignal, binding?: WorkBinding) {
  const approved = await requestIntegrationBinding(scope, "calendar", "calendar.sync", { entity_id: entityId }, read)
  const db = getPersistenceClient()
  return async () => !signal.aborted && canUseFeed(scope) && approved?.ok === true &&
    (!binding || (approved.value.binding.id === binding.id && approved.value.binding.generation === binding.generation)) &&
    (await validateIntegrationScope(approved.value, db, read)).ok && await canReadBoardAggregate(db, scope) &&
    (await selectedImports()).includes(entityId)
}

export async function readCalendarFeed({ request, url, locals }: APIContext, scope: BoardScope, adminPreview: boolean) {
  const params = url.searchParams
  const entityId = params.get("entity_id")
  const start = params.get("start")
  const end = params.get("end")
  if (!entityId || !start || !end || ["entity_id", "start", "end"].some(key => params.getAll(key).length !== 1)) {
    return apiJson({ ok: false, errorCode: "MISSING_PARAMS", message: "Specify one entity_id, start and end." }, 400)
  }
  if (!canUseFeed(scope)) return apiError("Open the calendar from Meitheal.", 403)
  if (adminPreview) {
    const access = await currentSettingsAccess(request, locals, true)
    if (access instanceof Response) return access
  }
  const operationAllowed = await calendarReadGuard(scope, entityId, request.signal)
  if (!await operationAllowed()) return apiError("This Calendar source is unavailable.", 404)

  try {
    const [events, features] = await Promise.all([
      listCalendarEvents(entityId, start, end, { operationAllowed }),
      adminPreview ? 0 : getCalendarEntityFeatures(entityId, { operationAllowed }),
    ])
    const access = await currentSettingsAccess(request, locals, adminPreview)
    if (access instanceof Response) return access
    if (!await operationAllowed()) return apiError("Calendar access changed.", 409)
    if (adminPreview) return apiJson({ entity_id: entityId, events })
    const approved = await requestIntegrationBinding(scope, "calendar", "calendar.sync", { entity_id: entityId }, read)
    if (!approved?.ok) return apiError("Calendar access changed.", 409)
    const visible = await visibleCalendarDates(approved.value.binding, events, locals.timezone || "Europe/Dublin", start, end, operationAllowed)
    if (!await operationAllowed()) return apiError("Calendar access changed.", 409)
    return apiJson({
      ok: true, entity_id: entityId, events: visible,
      supported_features: {
        create: (features & CalendarFeature.CREATE_EVENT) !== 0,
        update: (features & CalendarFeature.UPDATE_EVENT) !== 0,
        delete: (features & CalendarFeature.DELETE_EVENT) !== 0,
      },
    })
  } catch {
    if (!await operationAllowed()) return apiError("Calendar access changed.", 409)
    return apiJson({ ok: false, errorCode: "FETCH_FAILED" }, 502)
  }
}
