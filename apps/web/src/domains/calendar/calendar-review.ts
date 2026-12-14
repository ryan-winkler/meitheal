import { CalendarWriteRefused } from "@domains/ha"
import {
  boardAdministratorExpiry, getPersistenceClient, readCalDAVApproval, readWorkDestinations, resolveIntegrationScope,
  TaskRepository, validateIntegrationScope, validateTaskOperation, type BoardScope, type WorkBinding,
} from "@domains/tasks"
import { shiftCalendarDay } from "../../lib/calendar-day"
import { isClosedStatus } from "../../lib/status-config"
import { calendarExportWindow } from "./calendar-event-dates"
import { decodeCalendarSetting, hasCalendarSyncOptOut } from "./calendar-policy"
import { exportKeys, isImportedCalendarTask, manualCalendarTargets } from "./calendar-bridge"
import { serializeCalendarDelivery } from "./calendar-delivery"
import { readCalDAVProfile, selectableCollectionId } from "./caldav-collections"
import { CalDAVWriteRefused, discoverCalendars } from "./caldav-client"
import { bound, compareAppointments, davDestination, fingerprint, haDestination, linkedRule,
  type Appointment, type Destination, type Link } from "./linked-event"

const read = { resource: "task", action: "read" } as const
const edit = { resource: "task", action: "edit" } as const
type Task = NonNullable<Awaited<ReturnType<TaskRepository["findById"]>>>
type Target = { id: string, name: string, binding: WorkBinding, path: string, open?: () => Promise<Destination> }
type Request = { task: string, target?: string, action?: string, version?: string, date?: string }
export class CalendarChanged extends Error {}

function requireCurrent(ok: unknown): asserts ok {
  if (!ok) throw new CalendarChanged()
}

async function targets(scope: BoardScope, task: Task, disconnect: boolean) {
  const db = getPersistenceClient()
  const result: Target[] = []
  const bindings = (await readWorkDestinations(db))?.bindings ?? []
  const manual = await manualCalendarTargets(scope, undefined, bindings)
  let unavailable = false
  for (const binding of bindings) {
    if (!binding.enabled || binding.retired || binding.destination.boardId !== scope.boardId ||
        binding.purpose !== "calendar.sync" || !["calendar", "caldav"].includes(binding.integration)) continue
    const access = await resolveIntegrationScope(db, binding.id, binding.generation, read, scope, edit)
    if (!access.ok || !await validateTaskOperation(db, access.value.scope, task.id, read)) continue
    const allowed = async () => (await validateIntegrationScope(access.value, db, read)).ok &&
      await validateTaskOperation(db, scope, task.id, edit) && await validateTaskOperation(db, access.value.scope, task.id, read) &&
      (await new TaskRepository(db, scope).findById(task.id))?.task_version === task.task_version
    if (binding.integration === "calendar") {
      const writable = manual?.some(item => item.binding.id === binding.id)
      const check = async () => await allowed() && Boolean((await manualCalendarTargets(scope, binding.sourceId))
        ?.some(item => item.binding.id === binding.id && item.binding.generation === binding.generation))
      result.push({ binding, id: binding.id, name: binding.sourceId.slice(9).replaceAll("_", " "), path: binding.sourceId,
        ...writable && boardAdministratorExpiry(scope) ? { open: () => haDestination(binding.sourceId, check) } : {} })
      continue
    }
    if (await isImportedCalendarTask(task.id, access.value)) {
      const paths = await new TaskRepository(db, access.value.scope).approvedImportPaths(access.value, task.id)
      for (const path of paths) result.push({ binding, path, id: binding.id + "/" + fingerprint(path), name: "CalDAV · " + path })
      continue
    }
    if (!boardAdministratorExpiry(scope)) continue
    const paths = await new TaskRepository(db, access.value.scope).approvedLinkPaths(access.value, task.id)
    try {
      const approval = await readCalDAVApproval(db, binding)
      const profile = await readCalDAVProfile()
      if (!approval || !profile || disconnect) continue
      const { decryptCalDAVPassword } = await import("../../pages/api/integrations/calendar/caldav-credentials")
      const config = { url: profile.url, username: profile.username, password: decryptCalDAVPassword(profile.encrypted, { readOnly: true }) }
      const check = async () => await allowed() &&
        JSON.stringify(await readCalDAVProfile()) === JSON.stringify(profile) &&
        JSON.stringify(await readCalDAVApproval(db, binding)) === JSON.stringify(approval)
      const found = await discoverCalendars(config, { operationAllowed: check })
      for (const id of approval.collections) {
        const matches = found.filter(calendar => selectableCollectionId(config.url, calendar.href) === id)
        if (matches.length !== 1) continue
        const calendar = matches[0]!
        const path = new URL(calendar.href, config.url).pathname.replace(/\/+$/, "") || "/"
        result.push({ binding, id: binding.id + "/" + fingerprint(path), path,
          name: "CalDAV · " + calendar.displayName + (found.filter(item => item.displayName === calendar.displayName).length > 1 ? " · " + path : ""),
          open: async () => davDestination(config, calendar, check) })
      }
    } catch { unavailable = true }
    finally {
      for (const path of paths) {
        const id = binding.id + "/" + fingerprint(path)
        if (!result.some(item => item.id === id)) result.push({ binding, id, path, name: "CalDAV · " + path })
      }
    }
  }
  return { result, unavailable }
}

function windowFor(task: Task, timezone: string): Appointment | null {
  const event = task.task_kind === "calendar_event"
  const first = event && task.start_date || task.due_date
  const window = first && calendarExportWindow(first, event ? task.end_date : null, timezone)
  if (!window) return null
  return { title: task.title, start: bound(window.start), end: bound(window.end) }
}

function taskFields(value: Appointment, task: Task): Record<string, string> {
  requireCurrent(value.title.trim() && value.title.length <= 500 && !/[\r\n]/.test(value.title))
  const start = bound(value.start)
  const end = value.end.length === 10 ? shiftCalendarDay(value.end, -1) : bound(value.end)
  requireCurrent(calendarExportWindow(start, end, "UTC"))
  if (task.task_kind !== "calendar_event") {
    requireCurrent(calendarExportWindow(start, null, "UTC")?.end.replace(".000Z", "Z") === bound(value.end))
    return { title: value.title, due_date: start }
  }
  return { title: value.title, start_date: start, end_date: end }
}

export async function reviewCalendar(scope: BoardScope, input: Request) {
  const db = getPersistenceClient()
  const repo = new TaskRepository(db, scope)
  requireCurrent(await validateTaskOperation(db, scope, input.task, edit))
  const task = await repo.findById(input.task)
  requireCurrent(task && Number.isSafeInteger(task.task_version))
  const { result, unavailable } = await targets(scope, task, input.action === "unlink")
  if (!input.target) return { choices: result.map(({ id, name }) => ({ id, name })), unavailable }
  const target = result.find(item => item.id === input.target)
  requireCurrent(target)
  const { binding, path } = target
  return serializeCalendarDelivery(task.id, path, async () => {
    const access = await resolveIntegrationScope(db, binding.id, binding.generation, read, scope, edit)
    requireCurrent(access.ok)
    const context = access.value
    const service = new TaskRepository(db, context.scope)
    const current = async () => (await validateIntegrationScope(context, db, read)).ok &&
      await validateTaskOperation(db, scope, task.id, edit) &&
      await validateTaskOperation(db, context.scope, task.id, read) &&
      (await repo.findById(task.id))?.task_version === task.task_version
    requireCurrent(await current())
    const settings = await repo.getSettings(exportKeys)
    const timezone = String(decodeCalendarSetting(settings.timezone) ?? "Europe/Dublin")
    const local = windowFor(task, timezone)
    const record = await service.calendarDecision(context, task.id, path)
    let revision = record?.revision ?? ""
    const version = (...parts: unknown[]) => fingerprint([task.id, task.task_version, target.id, binding.generation, revision, ...parts])
    const act = input.action
    let receipt: { confirmationId: string, externalId: string, payload: string | null } | undefined
    const save = async (value: object) => {
      revision = await service.saveCalendarDecision(context, task.id, task.task_version!, path, revision, JSON.stringify(value), receipt)
      requireCurrent(revision)
    }

    if (await isImportedCalendarTask(task.id, context)) {
      const sources = (await service.listCalendarSyncReferences(context, path)).filter(row => row.taskId === task.id && !row.suppressed)
      if (sources.length !== 1) return { message: "Choose the original calendar for this import." }
      const source = sources[0]!
      const saved = JSON.parse(source.payload ?? "{}")
      const occurrences: { start?: string, dtstart?: string, original_start?: string }[] =
        saved.occurrences?.length ? saved.occurrences : [saved]
      const dates = occurrences.map(o => o.original_start ?? o.start ?? o.dtstart).filter(Boolean) as string[]
      const moved = Object.fromEntries(occurrences.filter(o => o.original_start && o.start && o.original_start !== o.start)
        .map(o => [o.original_start, o.start]))
      const decision = record ? JSON.parse(record.state) : {}
      receipt = source
      const key = version(source.confirmationId, source.externalId, source.payload)
      const uncertain = source.source === "ha.calendar_sync" && saved.idless === true
      const canSeparate = uncertain && saved.series && !saved.rrule && source.externalId.startsWith("ha-cal-series-" + path + "-") &&
        dates.length > 1 && !decision.separate && !decision.retired && !decision.omitted?.length && !decision.from
      if (!act) return { version: key, dates, moved, decision: { retired: decision.retired, omitted: decision.omitted,
        from: decision.from, separate: decision.separate }, uncertain, canSeparate,
        message: "Confirm cancellations here. Changes affect this Board only. You can restore the dates later." }
      requireCurrent(input.version === key && ["restore", "omit", "future", "retire", "separate"].includes(act))
      requireCurrent(!decision.separate || act === "retire" || act === "restore")
      if (act === "restore") await save(decision.separate ? { ...decision, retired: false } : {})
      else if (act === "retire") await save({ ...decision, retired: true })
      else if (act === "separate") {
        requireCurrent(canSeparate)
        await save({ separate: true, first: dates[0], siblings: occurrences.slice(1).map(o => ({
          ...o, key: "ha-cal-" + path + "-" + saved.summary + "-" + o.start
        })) })
      } else {
        requireCurrent(input.date && dates.includes(input.date))
        if (act === "future") await save({ ...decision, from: input.date })
        else await save({ ...decision, omitted: [...new Set([...(decision.omitted ?? []), input.date])] })
      }
      return { changed: true }
    }
    if (!boardAdministratorExpiry(scope)) return { message: "Only an administrator can link an event on an approved writable calendar." }
    const link: Link | null = record ? JSON.parse(record.state) : null
    if (link) requireCurrent(typeof link.reference === "string" && link.base)
    if (link?.closed) return { message: link.closed === "removed" ? "The linked event was removed. Your task is unchanged." :
      "This task is disconnected. Check the original calendar before creating another event." }
    const detachVersion = version("disconnect")
    if (act === "unlink") {
      requireCurrent(link && input.version === detachVersion)
      await save({ ...link, closed: "detached" })
      return { changed: true }
    }
    const pendingMessage = () => link?.pending ? "The previous " +
      ({ create: "creation", update: "update", delete: "deletion" })[link.pending] + " is unconfirmed. " : ""
    const disconnectedOnly = (message: string) => {
      requireCurrent(!act)
      return link ? { version: detachVersion, base: link.base, proposed: link.proposed, actions: ["unlink"], rule: link.rule,
        message: pendingMessage() + message } : { message }
    }
    if (!target.open || hasCalendarSyncOptOut(task.labels))
      return disconnectedOnly("Sharing is disabled for this task or calendar.")
    if (isClosedStatus(task.status) || !local)
      return disconnectedOnly("Open the saved task and check its dates before sharing.")
    const rule = binding.integration === "caldav" && task.task_kind === "calendar_event" ? linkedRule(task.recurrence_rule) : undefined
    if (link && (link.rule !== rule || (task.task_kind === "calendar_event" && task.recurrence_rule && !rule)))
      return disconnectedOnly("The repeat pattern changed. Check the original calendar.")
    const supported = (item: Appointment) => binding.integration !== "caldav" ||
      (!item.start.includes(".") && !item.end.includes("."))
    if (!link && !supported(local))
      return disconnectedOnly("Choose whole seconds for CalDAV dates before sharing.")
    const dispatch = async (reference: string, write: () => Promise<void>) => {
      try { await write() }
      catch (error) {
        if (!(error instanceof CalendarWriteRefused || error instanceof CalDAVWriteRefused)) throw error
        if (!await service.revertRefusedCalendarWrite(context, task.id, path, revision, reference, record?.state ?? null))
          throw new Error("Calendar claim changed")
        throw new CalendarChanged()
      }
    }
    const destination = await target.open().catch(() => null)
    if (!destination) return disconnectedOnly("The calendar could not be reached. Check the original calendar.")
    if (!link) {
      if (binding.integration === "calendar" && (await service.hasCalendarDelivery(context, task.id)))
        return { message: "A previous send has no verified event ID. Check Home Assistant before making changes." }
      if (task.task_kind === "calendar_event" && task.recurrence_rule && !rule)
        return { message: "Manage this repeat rule in the original calendar. No event has been sent." }
      const key = version(local, rule)
      if (!destination.create) return { message: "This calendar does not advertise permission to create an event." }
      if (!act) return { version: key, local, rule, actions: ["create"],
        message: "Share the saved title, dates and a unique Meitheal reference. This grants access to this event only." }
      requireCurrent(key === input.version && act === "create" && await current())
      const reference = crypto.randomUUID().replaceAll("-", "")
      const next: Link = { reference, base: local, pending: "create", ...rule ? { rule } : {} }
      if (binding.integration === "calendar") {
        const result = await service.recordCalendarExport(context, task.id, task.task_version!, reference,
          { kind: "reserve", start: local.start, end: local.end, settings, keys: exportKeys, multiple: false, linkedState: JSON.stringify(next) })
        requireCurrent(result === "reserved")
        revision = reference
      } else await save(next)
      await dispatch(reference, () => destination.create!(next))
      return { changed: true }
    }

    const remote = await destination.read(link, local).catch(() => undefined)
    requireCurrent(await current())
    if (remote && link.pending === "create" && !act) {
      if (binding.integration === "calendar") {
        await service.recordCalendarExport(context, task.id, task.task_version!, link.reference, { kind: "acknowledge" })
      }
      link.uid = remote.uid
      link.providerVersion = remote.version
      delete link.pending
      await save(link)
    }
    const key = version(remote?.version, local)
    if (act) requireCurrent(key === input.version)
    if (remote === undefined) return disconnectedOnly("Unable to read a compatible event. Check the original calendar and refresh.")
    if (!remote && link.pending === "delete") return disconnectedOnly(
      "The event was not found. Check the calendar before disconnecting. No deletion will be retried automatically.")
    if (!remote || link.uid !== remote.uid) return disconnectedOnly(
      "No unique, compatible event was confirmed. Check the original calendar or refresh later. No second event will be sent.")
    const changes = compareAppointments(link.base, local, remote.value)
    const equal = (a: Appointment, b: Appointment) => fingerprint(a) === fingerprint(b)
    const resolve = (chosen: Appointment) => changes.conflicts.length ? {
      title: changes.conflicts.includes("title") ? chosen.title : changes.merged.title,
      start: changes.conflicts.includes("time") ? chosen.start : changes.merged.start,
      end: changes.conflicts.includes("time") ? chosen.end : changes.merged.end,
    } : chosen
    const pull = resolve(changes.remote)
    const push = resolve(changes.local)
    const actions = ["unlink"]
    if (remote.remove) actions.push("delete")
    const sync = !equal(changes.local, changes.remote) || !equal(changes.local, changes.base) || link.pending
    if (sync) {
      const canApply = (item: Appointment) => equal(item, changes.remote) || (remote.update && supported(item))
      if (canApply(pull)) actions.push("pull")
      if (remote.update && supported(push)) actions.push("push")
      if (!changes.conflicts.length && canApply(changes.merged)) actions.unshift("merge")
    }
    if (!act) return { version: key, detachVersion: version("disconnect"), ...changes, actions, rule: link.rule, proposed: link.proposed, message: link.pending
      ? pendingMessage() + "Compare both copies before continuing."
      : !supported(local) ? "Choose whole seconds before sending these dates to CalDAV."
      : sync ? "Review the changes to the saved appointment." : "These dates and titles agree." }
    requireCurrent(actions.includes(act) && await current())
    if (act === "delete") {
      requireCurrent(remote.remove)
      await save({ ...link, pending: "delete" })
      await dispatch(link.reference, remote.remove)
      await save({ ...link, closed: "removed" })
      return { changed: true }
    }
    const value = act === "merge" ? changes.merged : act === "pull" ? pull : push
    let providerVersion = remote.version
    const fields = taskFields(value, task)
    if (!equal(value, changes.remote)) {
      requireCurrent(remote.update && supported(value))
      await save({ ...link, proposed: value, pending: "update" })
      await dispatch(link.reference, () => remote.update!(value))
      const confirmed = await destination.read({ ...link, proposed: value }, local)
      requireCurrent(confirmed && confirmed.uid === remote.uid && equal(compareAppointments(value, value, confirmed.value).remote, value))
      providerVersion = confirmed.version
    }
    requireCurrent(await current())
    if (!equal(value, changes.local)) {
      const updated = await repo.updateTask(task.id, fields, { version: { updatedAt: task.task_version! } })
      requireCurrent(updated.ok)
    }
    const latest = await repo.findById(task.id)
    requireCurrent(latest && fingerprint(windowFor(latest, timezone)) === fingerprint(value))
    const { pending, proposed, ...rest } = link
    requireCurrent(await service.saveCalendarDecision(context, task.id, latest.task_version!, path, revision, JSON.stringify({ ...rest, base: value, providerVersion })))
    return { changed: true }
  })
}
