/**
 * Manual Push Task to Calendar API
 *
 * POST /api/integrations/calendar/push
 * Body: { task_id: string, task_version?: number, entity_id?: string, include_details?: boolean }
 *
 * Pushes a single authorized task to the Board's enabled Home Assistant calendar
 * sync binding(s) on demand. Enforces board scope authorization before processing,
 * rejects imported calendar tasks and Meitheal reminder artifacts to preserve the
 * strict one-ticket-per-invite invariant.
 *
 * @domain calendar
 * @bounded-context integration
 */
import type { APIRoute } from "astro"
import {
  TaskRepository,
  getPersistenceClient,
  resolveIntegrationScope,
  type IntegrationScope,
} from "@domains/tasks"
import {
  hasCalendarSyncOptOut,
  isImportedCalendarTask,
  isMeithealOriginatedEvent,
  deliverTaskToCalendar,
  manualCalendarTargets,
} from "@domains/calendar"
import { withBoardScope } from "@lib/board-http"
import { apiJson, apiError } from "@lib/api-response"
import { logApiError } from "@lib/api-logger"

export const POST: APIRoute = withBoardScope(
  { resource: "task", action: "edit" },
  async (context, scope) => {
    try {
      const raw: unknown = await context.request.json().catch(() => null)
      if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
        return apiError("Provide a valid task_id to push to a calendar.", 400)
      }
      const body = raw as Record<string, unknown>
      if (Object.hasOwn(body, "board_id")) {
        return apiError("Select the Board using the request context.", 400)
      }
      const taskId = typeof body.task_id === "string" ? body.task_id.trim() : ""
      if (!taskId || taskId.length > 128) {
        return apiError("task_id is required.", 400)
      }
      const requestedEntityId =
        typeof body.entity_id === "string" && body.entity_id.trim()
          ? body.entity_id.trim()
          : undefined

      if (Object.hasOwn(body, "entity_id") && (!requestedEntityId || !/^calendar\.[a-z0-9_]+$/.test(requestedEntityId))) {
        return apiError("Choose one Home Assistant calendar or omit entity_id.", 400)
      }

      if (Object.hasOwn(body, "include_details") && typeof body.include_details !== "boolean") {
        return apiError("Use true or false for include_details.", 400)
      }
      const version = body.task_version
      if (version !== undefined && (typeof version !== "number" || !Number.isSafeInteger(version) || version < 0)) {
        return apiError("Use the saved task_version.", 400)
      }
      const db = getPersistenceClient()
      const repo = new TaskRepository(db, scope)
      const task = await repo.findById(taskId)
      if (!task) {
        return apiError("Task not found on this Board.", 404)
      }
      if (version !== undefined && version !== Number(task.task_version)) {
        return apiError("The task changed. Reload it before creating an event.", 409)
      }
      if (hasCalendarSyncOptOut(task.labels)) {
        return apiError("This task has the no-sync label. Remove the label to send it to a calendar.", 409)
      }

      const scheduledStart =
        task.task_kind === "calendar_event"
          ? typeof task.start_date === "string" && task.start_date.trim()
            ? task.start_date.trim()
            : task.due_date
          : task.due_date
      if (typeof scheduledStart !== "string" || !scheduledStart.trim()) {
        return apiError(
          "Set a due date or event start time before pushing to a calendar.",
          400
        )
      }

      if (
        isMeithealOriginatedEvent(
          task.title,
          typeof task.description === "string" ? task.description : null
        )
      ) {
        return apiError(
          "Calendar reminder artifacts cannot be pushed back to a calendar.",
          409
        )
      }

      const targets = await manualCalendarTargets(scope, requestedEntityId)
      if (!targets) {
        return apiError(
          "No calendar sync binding is enabled for this Board. Configure one in Settings → Integrations.",
          404
        )
      }

      const bindings = targets.map(({ binding }) => binding)
      if (!bindings.length) return apiError("Check the export direction and manual push setting for this Board.", 409)
      const multiple = bindings.length > 1
      const pushedEntityIds: string[] = []
      let existing = 0, reminders = 0, uncertain = 0, unavailable = 0, invalidDates = false
      const delivered: IntegrationScope[] = []
      for (const binding of bindings) {
        const resolved = await resolveIntegrationScope(
          db,
          binding.id,
          binding.generation,
          { resource: "task", action: "read" },
          scope,
          { resource: "task", action: "edit" }
        )
        if (!resolved.ok) continue
        if (await isImportedCalendarTask(taskId, resolved.value)) {
          return apiError("This task came from a calendar. Manage the original event there.", 409)
        }
        const result = await deliverTaskToCalendar(resolved.value, taskId, true, body.include_details !== false,
          multiple ? "multiple" : "single", version)
        if (result === "created" || result === "existing" || result === "reminder") delivered.push(resolved.value)
        if (result === "created") pushedEntityIds.push(binding.sourceId)
        if (result === "existing" || result === "reminder") existing++
        if (result === "reminder") reminders++
        if (result === "uncertain") uncertain++
        if (result === "unavailable") unavailable++
        if (result === "invalid_dates") invalidDates = true
      }

      const pushed = pushedEntityIds.length
      if (!pushed && !existing && !uncertain) {
        if (invalidDates) return apiError("Check the event dates and times. Use a valid end after the start and avoid missing or repeated local times when the clocks change.", 409)
        return unavailable
          ? apiError("Check that Home Assistant is connected and the calendar allows new events.", 502)
          : apiError("Check the date, export direction and manual push setting for this Board.", 409)
      }
      const skipped = bindings.length - pushed - existing - uncertain
      // An interrupted or incomplete send keeps its provisional partial result across restarts.
      const recorded = !multiple || delivered.length !== bindings.length ||
        await repo.completeCalendarExportCoverage(taskId, delivered).catch(() => false)
      const status = uncertain || !recorded ? "uncertain" : skipped ? "partial" : reminders === bindings.length ? "reminder" : pushed ? "created" : "existing"
      const message = status === "uncertain"
        ? "Delivery is uncertain. Check the calendar in Home Assistant before creating an event there."
        : skipped
          ? "Some calendars were skipped. Check the events in Home Assistant and the export settings."
          : status === "reminder"
            ? "A due reminder already covers this task. Check Home Assistant."
            : "Manage changes and deletions in the Home Assistant calendar."
      return apiJson({
        ok: status === "created", status, pushed, existing, uncertain, skipped,
        linked: false, entityIds: pushedEntityIds, message,
        ...(!pushed ? { error: message } : {}),
      }, pushed ? 200 : 409)
    } catch (error) {
      logApiError("calendar-push", "POST error", error)
      return apiError("Failed to push task to calendar.")
    }
  },
  { write: true }
)
