import { safeFetch } from "./safe-fetch"

/** Build a single HA panel destination. A session-specific ingress path must never be shared. */
export function panelWorkPath(slug: string, route: string): string | null {
  if (!/^[a-z0-9_-]{1,128}$/.test(slug) || slug === "unknown") return null
  return `/${slug}?meitheal=${encodeURIComponent(route).replace(/%2F/gi, "/")}`
}

export async function shareWorkLink(route: string, signal: AbortSignal): Promise<string | null> {
  if (!window.__ingress_path) return new URL(route, location.origin).href
  // Prefer the active HA panel to keep the clipboard operation within the click.
  try {
    const host = window.parent
    if (host !== window && host.location.origin === location.origin && host.document.querySelector("home-assistant")) {
      const path = panelWorkPath(host.location.pathname.slice(1).replace(/\/$/, ""), route)
      if (path) return location.origin + path
    }
  } catch {
    // A sandboxed frame can still ask its own server for the installation slug.
  }
  try {
    const deadline = AbortSignal.any([signal, AbortSignal.timeout(4000)])
    const response = await safeFetch("/api/health", { signal: deadline, redirect: "error", cache: "no-store" })
    if (!response.ok) return null
    const { addon_slug: slug, supervisor_reachable: reachable } = await response.json()
    const path = reachable === true && typeof slug === "string" && panelWorkPath(slug, route)
    return path ? location.origin + path : null
  } catch {
    return null
  }
}
