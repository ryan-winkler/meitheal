import type { Client } from "@libsql/client"
import type { WorkBinding } from "./integration-destinations"
import { SettingsRepository } from "./persistence/settings-repository"

const seriesKey = (binding: WorkBinding) => `calendar:series:${binding.id}`

/** Keep only the uninterrupted range of equivalent schedules. A different generation
 * (profile, Board, permissions or selection change) breaks the chain automatically. */
export async function firstSeriesGeneration(db: Pick<Client, "execute" | "batch">, binding: WorkBinding) {
  const marker = (await new SettingsRepository(db).getByKey(seriesKey(binding)))?.value
  if (marker && typeof marker === "object" && "generation" in marker && marker.generation === binding.generation &&
      "first" in marker && typeof marker.first === "number" && Number.isSafeInteger(marker.first) &&
      marker.first > 0 && marker.first < binding.generation) return marker.first
  return binding.generation
}

/** Call inside the same transaction that advances the receiver by one generation. */
export async function retainCalendarSeries(tx: Pick<Client, "execute" | "batch">, binding: WorkBinding) {
  const first = await firstSeriesGeneration(tx, binding)
  await tx.execute({
    sql: "INSERT INTO settings(key,value,updated_at) VALUES(?,?,?) ON CONFLICT(key) DO UPDATE SET value=excluded.value,updated_at=excluded.updated_at",
    args: [seriesKey(binding), JSON.stringify({ first, generation: binding.generation + 1 }), Date.now()]
  })
}

/** Only an inbound, previously repeating series can reuse an earlier deletion receipt. */
export function sameCalendarSeries(binding: WorkBinding, entity: string, row: Record<string, unknown>) {
  if (typeof row.payload !== "string") return false
  try {
    const payload = JSON.parse(row.payload)
    if (payload?.series !== true && ![payload?.rrule, payload?.inferred_rrule].some(rule =>
      typeof rule === "string" && rule.trim())) return false
    return binding.integration === "calendar"
      ? row.source === "ha.calendar_sync" && binding.sourceId === entity && payload.entity_id === entity
      : binding.integration === "caldav" && row.source === "caldav" && payload.calendar_href === entity
  } catch { return false }
}
