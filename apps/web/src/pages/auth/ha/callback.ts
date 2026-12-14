import type { APIRoute } from "astro"
import { finishHomeAssistant, signInRedirect } from "@domains/auth"
import { getPersistenceClient } from "@domains/tasks"

export const GET: APIRoute = async ({ request, locals }) => {
  const response = await finishHomeAssistant(getPersistenceClient(), request, locals.localAccount).catch(() => null)
  return response ?? signInRedirect(locals.localAccount ? "/settings?provider=failed#sign-in" : "/sign-in?provider=failed")
}
