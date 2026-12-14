import type { APIRoute } from "astro"
import { withBoardScope } from "@lib/board-http"
import { readCalendarFeed } from "@lib/calendar-read-access"

export const GET: APIRoute = withBoardScope({ resource: "task", action: "read" },
  (context, scope) => readCalendarFeed(context, scope, false))
