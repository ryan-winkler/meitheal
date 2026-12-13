import type { APIRoute } from "astro"
import {
  TaskRepository, getPersistenceClient, readCalDAVApproval, readWorkDestinations, saveCalDAVApproval,
  prepareWorkIntegrationSettings, saveWorkIntegrationSettings, validCalendarInterval, type BoardScope, type WorkBinding, type WorkOperation,
} from "@domains/tasks"
import {
  readHACalendarPlan, MAX_HA_CALENDAR_BINDINGS, getCalendarSyncConfigs, calendarSyncResult, ticketDetailsEnabled,
  getCalendarSyncStatus, syncFromHA, syncCalDAVEvents, startCalendarSync, stopCalendarSync,
  listApprovedProfile, refreshCalDAV, refreshHACalendars, isCalendarMode,
} from "@domains/calendar"
import { journaledBoardCommandAck, withBoardScope } from "@lib/board-http"
import { currentSettingsAccess } from "@lib/current-settings-access"
import { apiJson, apiError, apiProblem, ProblemTypes } from "@lib/api-response"
import { requestIntegrationBinding } from "@lib/integration-binding-access"

const operation: WorkOperation = { resource: "board", action: "manage" }
const approvalChanged = () => apiError("Calendar approval changed. Refresh and review the Board destination.", 409)
type Input = Record<string, unknown>

export const GET: APIRoute = withBoardScope({ resource: "task", action: "read" }, async ({ request, locals }, scope) => {
  const access = await currentSettingsAccess(request, locals, true)
  if (access instanceof Response) return access
  return apiJson({ ok: true, sync: await getCalendarSyncStatus(scope) })
})

async function configureHA(scope: BoardScope, body: Input) {
  const ids = body.entities
  const modes = body.sync_modes
  if (!Array.isArray(ids) || ids.length > 100 || ids.some(id => typeof id !== "string" || !/^calendar\.[a-z0-9_]+$/.test(id)) ||
    !modes || typeof modes !== "object" || Array.isArray(modes) ||
    Object.entries(modes).some(([id, mode]) => !ids.includes(id) || !isCalendarMode(mode)) ||
    !isCalendarMode(body.sync_mode) || !validCalendarInterval(body.interval_ms) ||
    typeof body.write_back !== "boolean" || typeof body.manual_push !== "boolean" || typeof body.write_ticket_details !== "boolean") {
    return apiError("Choose valid Home Assistant calendars, directions and interval.", 400)
  }
  const settings = {
    calendar_entities: [...new Set(ids)], calendar_entity: ids[0] ?? "",
    calendar_sync_enabled: ids.length ? "true" : "false", calendar_sync_interval_ms: String(body.interval_ms),
    calendar_sync_mode: body.sync_mode, calendar_sync_modes: modes,
    calendar_write_back: body.write_back, calendar_write_ticket_details: body.write_ticket_details,
    calendar_manual_push_enabled: body.manual_push,
  }
  const entries = Object.entries(settings).map(([key, value]) => ({ key, value: JSON.stringify(value) }))
  // The registration limit counts destinations across Boards, including multiple receivers for one source.
  const db = getPersistenceClient()
  const approval = await prepareWorkIntegrationSettings(db, scope.principal, Object.keys(settings))
  if (!approval) return approvalChanged()
  const current = await readWorkDestinations(db)
  if (!current) return approvalChanged()
  const selected = current.bindings.filter(binding => binding.enabled && binding.integration === "calendar" &&
    binding.purpose === "calendar.sync" && settings.calendar_entities.includes(binding.sourceId))
  if (selected.length > MAX_HA_CALENDAR_BINDINGS)
    return apiProblem({
      type: ProblemTypes.CALENDAR_LIMIT, status: 400,
      detail: `Choose at most ${MAX_HA_CALENDAR_BINDINGS} Home Assistant calendar destinations across all Boards.`,
    })
  if (!await saveWorkIntegrationSettings(db, scope.principal, entries, approval)) return approvalChanged()
  await refreshHACalendars()
  return journaledBoardCommandAck(scope, operation)
}

async function configureCalDAV(scope: BoardScope, binding: WorkBinding, action: string, body: Input) {
  if (body.binding_id !== binding.id || body.generation !== binding.generation) return approvalChanged()
  const approved = await requestIntegrationBinding(scope, "caldav", "calendar.sync", body, operation)
  if (!approved?.ok) return approvalChanged()
  const db = getPersistenceClient()
  if (action === "disable") {
    if (!await saveCalDAVApproval(db, scope, binding, null)) return approvalChanged()
  } else {
    const collections = body.collections
    if (action === "enable" && Array.isArray(collections) && new Set(collections).size !== collections.length)
      return apiError("Choose each CalDAV collection only once.", 400)
    const discovery = await listApprovedProfile(approved.value).catch(() => null)
    if (!discovery) return apiError("Check the saved CalDAV credentials and server access.", 502)
    const { collections: choices, unsupportedCollections } = discovery
    if (action === "discover") {
      const current = await readCalDAVApproval(db, binding)
      return apiJson({ ok: true, unsupportedCollections, collections: choices.map(choice => ({
        ...choice, selected: current?.collections.includes(choice.id) ?? false,
      })) })
    }
    if (!validCalendarInterval(body.interval_ms) || !Array.isArray(collections) || !collections.length ||
      collections.length > 100 || collections.some(id => !choices.some(choice => choice.id === id))) {
      return apiError("Choose a current CalDAV collection and a valid interval.", 400)
    }
    if (!await saveCalDAVApproval(db, scope, binding, { intervalMs: body.interval_ms, collections })) return approvalChanged()
  }
  await refreshCalDAV()
  return journaledBoardCommandAck(scope, operation)
}

export const POST: APIRoute = withBoardScope(operation, async (context, scope) => {
  const raw: unknown = await context.request.json().catch(() => null)
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return apiError("Choose a Calendar action and approved source.", 400)
  const body = raw as Input
  if (Object.hasOwn(body, "board_id")) return apiError("Select the Board using the request context.", 400)
  const action = body.action ?? "sync"
  if (typeof action !== "string" || !["sync", "enable", "disable", "discover", "configure"].includes(action)) {
    return apiError("Choose sync, enable, disable, discover or configure.", 400)
  }
  if (action !== "sync") {
    const access = await currentSettingsAccess(context.request, context.locals, true)
    if (access instanceof Response) return access
  }
  if (action === "configure") return configureHA(scope, body)
  const current = await readWorkDestinations(getPersistenceClient())
  const active = action === "sync" && body.binding_id === undefined && body.entity_id === undefined && body.entities === undefined
    ? (await getCalendarSyncStatus(scope)).entities.filter(entity => entity.syncMode !== "export") : null
  const candidates = current?.bindings.filter(binding => binding.enabled &&
    binding.destination.boardId === scope.boardId && binding.purpose === "calendar.sync" &&
    (binding.integration === "calendar" || binding.integration === "caldav" && (action === "sync" || body.binding_id === binding.id)) &&
    (!active || active.some(entity => entity.bindingId === binding.id && entity.generation === binding.generation)) &&
    (body.binding_id === undefined || binding.id === body.binding_id) &&
    (body.generation === undefined || binding.generation === body.generation) &&
    (body.entity_id === undefined || binding.sourceId === body.entity_id) &&
    (body.entities === undefined || Array.isArray(body.entities) && body.entities.includes(binding.sourceId))) ?? []
  if (!candidates.length) return apiError("Choose a current Calendar destination in this Board.", 404)
  if (action === "sync") {
    const pending = candidates.map(async binding => {
      const approved = await requestIntegrationBinding(scope, binding.integration, "calendar.sync", { binding_id: binding.id, generation: binding.generation }, operation)
      if (!approved?.ok) throw new Error("Calendar approval unavailable")
      return binding.integration === "caldav" ? syncCalDAVEvents(binding.id, scope, operation) : syncFromHA(binding.id, scope, operation)
    })
    const outcome = calendarSyncResult(candidates.map(binding => binding.id), await Promise.allSettled(pending))
    return apiJson(outcome, outcome.ok ? 200 : 502)
  }
  if (candidates.length === 1 && candidates[0]!.integration === "caldav") {
    return configureCalDAV(scope, candidates[0]!, action, body)
  }
  if (action === "discover") return apiError("Select a CalDAV destination.", 400)
  // Legacy clients can resume a saved job but cannot override its direction or privacy.
  const plan = action === "enable" ? await readHACalendarPlan() : null
  if (plan) {
    const requested = new Set(getCalendarSyncConfigs().map(job => job.bindingId))
    for (const binding of candidates) requested.add(binding.id)
    if (requested.size > MAX_HA_CALENDAR_BINDINGS)
      return apiError("Disable another Home Assistant calendar destination before enabling this one.", 409)
  }
  for (const binding of candidates) {
    if (action === "disable") {
      stopCalendarSync(binding.id, binding.generation)
      continue
    }
    const modes = body.sync_modes && typeof body.sync_modes === "object" && !Array.isArray(body.sync_modes) ? body.sync_modes as Input : {}
    const mode = Object.hasOwn(modes, binding.sourceId) ? modes[binding.sourceId] :
      body.sync_mode === undefined ? "bidirectional" : body.sync_mode
    const interval = body.interval_ms ?? 300000
    if (!isCalendarMode(mode) || !validCalendarInterval(interval) ||
      (body.write_back !== undefined && typeof body.write_back !== "boolean") ||
      (body.write_ticket_details !== undefined && typeof body.write_ticket_details !== "boolean")) return apiError("Choose a valid Calendar mode and interval.", 400)
    const approved = await requestIntegrationBinding(scope, "calendar", "calendar.sync", { binding_id: binding.id, generation: binding.generation }, operation)
    if (!approved?.ok) return approvalChanged()
    if (plan?.configured) {
      const job = plan.configs.find(item => item.bindingId === binding.id && item.generation === binding.generation)
      if (!job || ((body.sync_mode !== undefined || Object.hasOwn(modes, binding.sourceId)) && mode !== job.syncMode))
        return apiError("Use Calendar settings to select sources and change their direction.", 409)
      await startCalendarSync(job, approved.value)
      continue
    }
    const saved = mode !== "import" && body.write_ticket_details === undefined
      ? (await new TaskRepository(getPersistenceClient(), scope).getSettings(["calendar_write_ticket_details"])).calendar_write_ticket_details
      : undefined
    const writeTicketDetails = body.write_ticket_details ?? ticketDetailsEnabled(saved)
    await startCalendarSync({ bindingId: binding.id, generation: binding.generation, entityId: binding.sourceId, syncEnabled: true,
      syncMode: mode, writeBack: mode !== "import" && body.write_back === true,
      writeTicketDetails: mode !== "import" ? writeTicketDetails : false, syncIntervalMs: interval }, approved.value)
  }
  return apiJson({ ok: true })
}, { write: true })
