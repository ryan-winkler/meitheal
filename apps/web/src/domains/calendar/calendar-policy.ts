/** Settings rows may contain serialized JSON or legacy plain text. */
export function decodeCalendarSetting(raw?: string): unknown {
  if (raw === undefined) return undefined
  try { return JSON.parse(raw) } catch { return raw }
}

export function ticketDetailsEnabled(raw?: string): boolean {
  const value = decodeCalendarSetting(raw)
  return value === undefined || value === true || value === "true"
}

export function hasCalendarSyncOptOut(labels: string): boolean {
  try {
    const values: unknown = JSON.parse(labels)
    return !Array.isArray(values) || values.some(label => label === "no-sync" ||
      (label && typeof label === "object" && label.name === "no-sync"))
  } catch {
    return true
  }
}

/** A malformed direction must not turn a single-purpose calendar into a two-way source. */
export function calendarModeForEntity(settings: Record<string, unknown>, entity: string): "import" | "bidirectional" | "export" | null {
  const raw = settings.calendar_sync_modes
  const modes = typeof raw === "string" ? decodeCalendarSetting(raw) : raw
  if (modes !== undefined && (!modes || typeof modes !== "object" || Array.isArray(modes))) return null
  const mode = modes && Object.hasOwn(modes, entity) ? (modes as Record<string, unknown>)[entity]
    : settings.calendar_sync_mode === undefined ? "bidirectional" : settings.calendar_sync_mode
  return mode === "bidirectional" || mode === "import" || mode === "export" ? mode : null
}
