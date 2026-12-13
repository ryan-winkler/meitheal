import type { APIRoute } from "astro"
import { HierarchyRepository, getPersistenceClient, validateBoardScope } from "@domains/tasks"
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
    const [areas, projects] = await Promise.all([hierarchy.findAllAreas(), hierarchy.findAllProjects()])
    for (const { id, generation, destination } of dav) {
      const label = destination.projectId ? projects.find(project => project.id === destination.projectId)?.title
        : destination.areaId ? areas.find(area => area.id === destination.areaId)?.name : ""
      if (label !== undefined) destinations.push({ id, generation, label })
    }
  }
  const status = await getCalendarSyncStatus(scope)
  return apiJson({ ok: true, calendars: entities, bindings, destinations, sync: { ...status, eventCount: status.lastSyncEventCount } })
})
