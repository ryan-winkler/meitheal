import { createHash } from "node:crypto"
import { getPersistenceClient, validateIntegrationScope, type IntegrationScope } from "@domains/tasks"
import { discoverCalendars, resolveCalDAVHref } from "./caldav-client"
import { decodeCalendarSetting } from "./calendar-policy"

/** Never place provider URLs in the client or treat a display name as an identifier. */
export function collectionId(url: string, href: string): string {
  const target = resolveCalDAVHref(url, href)
  if (target.search || target.hash) throw new Error("Choose a CalDAV collection with a stable path.")
  return createHash("sha256").update(target.href.replace(/\/+$/, "")).digest("hex")
}

/** A provider may return unsupported paths alongside valid calendars. */
export function selectableCollectionId(url: string, href: string): string | null {
  if (!href.trim()) return null
  try {
    return collectionId(url, href)
  } catch {
    return null
  }
}

export async function readCalDAVProfile() {
  const { rows } = await getPersistenceClient().execute(
    "SELECT key,value FROM settings WHERE key IN ('caldav_url','caldav_username','caldav_password_enc') ORDER BY key"
  )
  const saved: Record<string, string> = {}
  for (const row of rows) saved[String(row.key)] = String(row.value)
  const url = decodeCalendarSetting(saved.caldav_url)
  return typeof url === "string" && url && saved.caldav_username && saved.caldav_password_enc
    ? { url, username: saved.caldav_username, encrypted: saved.caldav_password_enc }
    : null
}

export async function listApprovedProfile(context: IntegrationScope) {
  const profile = await readCalDAVProfile()
  if (!profile) throw new Error("Save a CalDAV profile first.")
  const { decryptCalDAVPassword } = await import("../../pages/api/integrations/calendar/caldav-credentials")
  const operationAllowed = async () =>
    (await validateIntegrationScope(context, getPersistenceClient(), { resource: "task", action: "read" })).ok &&
    JSON.stringify(await readCalDAVProfile()) === JSON.stringify(profile)
  const calendars = await discoverCalendars({
    url: profile.url, username: profile.username, password: decryptCalDAVPassword(profile.encrypted),
  }, { operationAllowed })
  if (!await operationAllowed()) throw new Error("CalDAV approval changed.")
  const choices = new Map<string, { name: string, path: string }>()
  const names = new Set<string>()
  const repeatedNames = new Set<string>()
  let unsupportedCollections = 0
  for (const { href, displayName } of calendars) {
    const id = selectableCollectionId(profile.url, href)
    if (!id) {
      unsupportedCollections++
      continue
    }
    if (choices.has(id)) continue
    if (names.has(displayName)) repeatedNames.add(displayName)
    names.add(displayName)
    choices.set(id, { name: displayName, path: resolveCalDAVHref(profile.url, href).pathname })
  }
  return {
    unsupportedCollections,
    collections: Array.from(choices, ([id, { name, path }]) => ({
      id, name: repeatedNames.has(name) ? `${name} · ${path}` : name,
    })),
  }
}
