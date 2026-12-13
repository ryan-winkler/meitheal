import { randomBytes } from "node:crypto"
import { signInPath } from "../../lib/sign-in-path"
import { standaloneOrigin } from "../../../scripts/installation-mode.mjs"

const targets = new Map<string, { path: string, expires: number }>()
const name = () => standaloneOrigin().startsWith("https:") ? "__Host-meitheal-return" : "meitheal-dev-return"

function pending(request: Request) {
  const prefix = name() + "="
  return request.headers.get("cookie")?.split(";").map(entry => entry.trim())
    .find(value => value.startsWith(prefix))?.slice(prefix.length)
}

export function requestSignIn(request: Request, path: string) {
  const previous = pending(request)
  if (previous) targets.delete(previous)
  const headers = new Headers({ location: "/sign-in", "cache-control": "no-store" })
  const now = Date.now()
  for (const [id, entry] of targets) if (entry.expires <= now) targets.delete(id)
  // Reopen only a canonical path. The destination resolves its current Board grants.
  if (targets.size < 512 && signInPath(path) !== "/boards") {
    const id = randomBytes(32).toString("base64url")
    targets.set(id, { path, expires: now + 300_000 })
    const secure = standaloneOrigin().startsWith("https:") ? "; Secure" : ""
    headers.append("set-cookie", name() + "=" + id + "; Max-Age=300; Path=/; HttpOnly; SameSite=Lax" + secure)
  }
  return new Response(null, { status: 303, headers })
}

export function takeDestination(request: Request) {
  const id = pending(request)
  const target = id && targets.get(id)
  if (id) targets.delete(id)
  return target && target.expires > Date.now() ? target.path : "/boards"
}
