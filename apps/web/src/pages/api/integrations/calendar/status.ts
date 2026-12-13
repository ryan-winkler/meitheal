import type { APIRoute } from "astro"
import { HierarchyRepository, getPersistenceClient, readCalDAVApproval, validateBoardScope } from "@domains/tasks"
import { getCalendarEntities } from "@domains/ha"
import { getCalendarSyncStatus } from "@domains/calendar"
import { withBoardScope } from "@lib/board-http"
import { currentSettingsAccess } from "@lib/current-settings-access"
import { visibleIntegrationBindings } from "@lib/integration-binding-access"
import { apiJson } from "@lib/api-response"

export const GET: APIRoute = withBoardScope({ resource: "task", action: "read" }, async ({ request, locals }, scope) => {
  const bindings = await visibleIntegrationBindings(scope, ["calendar", "caldav"])
  const access = await currentSettingsAccess(request, locals, false)
  const ids = new Set(bindings.map(binding => binding.sourceId))
  const entities = getCalendarEntities().filter(entity => !(access instanceof Response) && access.admin || ids.has(entity.entity_id)).map(entity => ({
    entity_id: entity.entity_id, friendly_name: entity.attributes?.friendly_name ?? entity.entity_id,
  }))
  const destinations = []
  const db = getPersistenceClient()
  const dav = bindings.filter(binding => binding.integration === "caldav" && binding.purpose === "calendar.sync")
  if (dav.length && !(access instanceof Response) && access.admin &&
    (await validateBoardScope(scope, db, { resource: "board", action: "manage" })).ok) {
    const hierarchy = new HierarchyRepository(db, scope)
    const areas = dav.some(({ destination }) => !destination.projectId && destination.areaId) &&
      (await validateBoardScope(scope, db, { resource: "area", action: "read" })).ok
      ? await hierarchy.findAllAreas() : []
    const projects = dav.some(({ destination }) => destination.projectId) &&
      (await validateBoardScope(scope, db, { resource: "project", action: "read" })).ok
      ? await hierarchy.findAllProjects() : []
    for (const binding of dav) {
      const { id, generation, destination } = binding
      const label = destination.projectId ? projects.find(project => project.id === destination.projectId)?.title
        : destination.areaId ? areas.find(area => area.id === destination.areaId)?.name : ""
      if (label === undefined) continue
      const approval = await readCalDAVApproval(db, binding)
      destinations.push({ id, generation, label, approvedIntervalMs: approval?.intervalMs ?? null })
    }
  }
  const status = await getCalendarSyncStatus(scope)
  return apiJson({ ok: true, calendars: entities, bindings, destinations, sync: { ...status, eventCount: status.lastSyncEventCount } })
})
