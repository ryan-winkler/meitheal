import { createLogger, defaultRedactionPatterns } from "@meitheal/domain-observability"
import type { Connection } from "home-assistant-js-websocket"
import { calendarDayFromInput } from "@lib/date"
import { getHAConnection } from "./ha-connection"

const logger = createLogger({
  service: "meitheal-web", env: process.env.NODE_ENV ?? "development", minLevel: "warn",
  enabledCategories: ["ha"], redactPatterns: defaultRedactionPatterns, auditEnabled: false,
})

type WeatherDay = { high: number, low: number, icon: "snowflake" | "sun" | "droplet" | "cloud", condition: string }
type Forecast = Record<string, WeatherDay>
type Entry = { expires: number, promise: Promise<Forecast | null> }
const cache = new WeakMap<Connection, Map<string, Entry>>()
function unavailable() {
  logger.log("warn", {
    event: "ha.weather.unavailable", domain: "ha", component: "planner-weather",
    request_id: "ha-system", message: "Calendar daily forecast unavailable",
  })
  return null
}

export function dailyForecast(input: unknown, timezone: string): Forecast {
  const result: Forecast = {}
  if (!Array.isArray(input)) return result
  for (const row of input.slice(0, 31)) {
    if (!row || typeof row.datetime !== "string" ||
      !Number.isFinite(row.temperature) || !Number.isFinite(row.templow)) continue
    const day = calendarDayFromInput(row.datetime, timezone)
    if (!day) continue
    const condition = typeof row.condition === "string" && /^[a-z-]{1,32}$/.test(row.condition) ? row.condition : ""
    const icon = condition.includes("snow") ? "snowflake" : /rain|pouring|hail/.test(condition) ? "droplet"
      : /wind|cloud|fog/.test(condition) ? "cloud" : "sun"
    result[day] = { high: Math.round(row.temperature), low: Math.round(row.templow), icon, condition }
  }
  return result
}

async function load(conn: Connection, entity: string, timezone: string) {
  const reply = await conn.sendMessagePromise<{ response?: Record<string, { forecast?: unknown }> }>({
    type: "call_service", domain: "weather", service: "get_forecasts",
    service_data: { type: "daily" }, target: { entity_id: entity }, return_response: true,
  })
  const forecast = dailyForecast(reply?.response?.[entity]?.forecast, timezone)
  if (!Object.keys(forecast).length) throw new Error("No daily forecasts")
  return forecast
}

/** Use the current HA connection as the cache boundary. Never store provider errors or household details. */
export async function plannerWeather(entity: string, timezone: string, allowed: () => Promise<boolean>) {
  if (!/^weather\.[a-z0-9_]+$/.test(entity)) return null
  let timer: ReturnType<typeof setTimeout> | undefined
  const deadline = new Promise<never>((_, reject) => {
    timer = setTimeout(() => reject(new Error("Weather unavailable")), 1200)
  })
  try {
    const conn = await Promise.race([getHAConnection(), deadline])
    if (!conn) return unavailable()
    if (!await Promise.race([allowed(), deadline])) return null
    const bucket = cache.get(conn) ?? new Map<string, Entry>()
    cache.set(conn, bucket)
    const key = entity + "/" + timezone
    const now = Date.now()
    const current = bucket.get(key)
    if (current && current.expires > now) return await Promise.race([current.promise, deadline])
    if (bucket.size >= 24) bucket.delete(bucket.keys().next().value!)
    const entry: Entry = { expires: now + 20 * 60_000, promise: Promise.race([load(conn, entity, timezone), deadline]).catch(() => {
      entry.expires = Date.now() + 60_000
      return unavailable()
    }) }
    bucket.set(key, entry)
    return await entry.promise
  } catch { return unavailable() }
  finally { clearTimeout(timer) }
}
