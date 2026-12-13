import { getIngressTransport } from "../../scripts/ingress-transport.mjs"

export function verifiedIngressUser(locals: App.Locals): { id: string, isAdmin: boolean } | null {
  const transport = getIngressTransport()
  if (!transport?.fromSupervisor || !transport.identityHeadersSafe
    || !locals.behindIngress || !locals.hassUserId || locals.agentToken) {
    return null
  }
  return { id: locals.hassUserId, isAdmin: locals.hassIsAdmin }
}

/** Personal task features accept either signed-in person. Never use this for HA permissions. */
export function verifiedWorkspaceUser(locals: App.Locals): { id: string, isAdmin: boolean } | null {
  if (!locals.localAccount) return verifiedIngressUser(locals)
  if (process.env.MEITHEAL_MODE !== "standalone" || locals.agentToken || locals.behindIngress) return null
  return { id: locals.localAccount.id, isAdmin: locals.localAccount.isAdmin }
}
