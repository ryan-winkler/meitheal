import type { APIRoute } from "astro"
import { getCalendarSyncStatus } from "@domains/calendar"
import { getCalendarEntities } from "@domains/ha"
import { apiJson } from "@lib/api-response"
import { withBoardScope } from "@lib/board-http"
import { readCalendarFeed, readableCalendarBindings } from "@lib/calendar-read-access"
import { currentSettingsAccess } from "@lib/current-settings-access"
import { POST as syncCalendar } from "../integrations/calendar/sync"

export const GET: APIRoute = withBoardScope({ resource: "task", action: "read" }, async (context, scope) => {
  const { request, url, locals } = context
  const sources = async () => (await readableCalendarBindings(scope) ?? []).map(binding => binding.sourceId)
  if (url.searchParams.get("configured") === "1") return apiJson({ entities: await sources() })
  if (["entity_id", "start", "end"].some(key => url.searchParams.has(key))) return readCalendarFeed(context, scope, true)

  const access = await currentSettingsAccess(request, locals, false)
  if (access instanceof Response) return access
  const ids = access.admin ? null : new Set(await sources())
  const calendars = getCalendarEntities().filter(entity => !ids || ids.has(entity.entity_id)).map(entity => ({
    entity_id: entity.entity_id, friendly_name: entity.attributes?.friendly_name ?? entity.entity_id,
  }))
  return apiJson({ calendars, ...(access.admin ? { sync: await getCalendarSyncStatus(scope) } : {}) })
})

export const POST: APIRoute = syncCalendar
