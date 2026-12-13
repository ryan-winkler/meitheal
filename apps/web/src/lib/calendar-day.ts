import type { Locale } from "./locale"

// CLDR 46.1 Gregorian month abbreviations for Irish. See public/licenses/unicode-cldr.txt.
const irishMonths = ["Ean", "Feabh", "Márta", "Aib", "Beal", "Meith", "Iúil", "Lún", "MFómh", "DFómh", "Samh", "Noll"]

const monthDayOptions = { month: "short", day: "numeric", timeZone: "UTC" } as const
let englishDate: Intl.DateTimeFormat | undefined
let englishMonthDay: Intl.DateTimeFormat | undefined
let browserMonthDay: Intl.DateTimeFormat | undefined

export function readStoredCalendarDay(value: string | null): string | undefined {
  return value?.match(/^(?:\d{4}|[+-]\d{6})-\d{2}-\d{2}(?=$|[Tt\s])/u)?.[0]
}

export function parseCalendarDay(day: string): Date | undefined {
  if (!/^\d{4}-\d{2}-\d{2}$/u.test(day)) return
  const date = new Date(day + "T00:00:00Z")
  if (Number.isFinite(date.getTime()) && date.toISOString().slice(0, 10) === day) return date
}

/** Format the stored calendar day without shifting it to the server or browser time zone. */
export function formatCalendarDay(value: string | null, locale: Locale | undefined, includeYear = false): string | undefined {
  const day = readStoredCalendarDay(value)
  const separator = value?.[10]
  if (day?.length !== 10 || (separator !== undefined && separator !== "T" && separator !== " ")) return

  const date = parseCalendarDay(day)
  if (!date) return

  // The Home Assistant image ships with English-only ICU data.
  if (locale === "ga") {
    const monthDay = `${date.getUTCDate()} ${irishMonths[date.getUTCMonth()]}`
    return includeYear ? `${monthDay} ${date.getUTCFullYear()}` : monthDay
  }

  if (includeYear) {
    return (englishDate ??= new Intl.DateTimeFormat("en", { dateStyle: "medium", timeZone: "UTC" })).format(date)
  }

  const formatter = locale === "en"
    ? (englishMonthDay ??= new Intl.DateTimeFormat("en-IE", monthDayOptions))
    : (browserMonthDay ??= new Intl.DateTimeFormat(undefined, monthDayOptions))
  return formatter.format(date)
}

export const DEFAULT_TIMEZONE = "Europe/Dublin"

let lastValidatedTimezone: { timeZone: string; valid: boolean } | undefined

export function isValidTimezone(timezone: string): boolean {
  if (!timezone) return false
  if (lastValidatedTimezone?.timeZone === timezone) return lastValidatedTimezone.valid
  let valid = true
  try {
    new Intl.DateTimeFormat("en", { timeZone: timezone })
  } catch {
    valid = false
  }
  lastValidatedTimezone = { timeZone: timezone, valid }
  return valid
}

export function resolveTimezone(timezone?: string): string {
  const candidate = timezone?.trim() ?? ""
  return isValidTimezone(candidate) ? candidate : DEFAULT_TIMEZONE
}

let calendarFormatter: { timeZone: string; format: Intl.DateTimeFormat } | undefined

/** Today's calendar date in the given timezone, as YYYY-MM-DD. */
export function calendarToday(timezone = DEFAULT_TIMEZONE, now = new Date()): string {
  const timeZone = resolveTimezone(timezone)
  if (calendarFormatter?.timeZone !== timeZone) {
    calendarFormatter = { timeZone, format: new Intl.DateTimeFormat("en", {
      timeZone, calendar: "iso8601", numberingSystem: "latn", year: "numeric", month: "2-digit", day: "2-digit",
    }) }
  }
  const parts = calendarFormatter.format.formatToParts(now)
  const year = parts.find(part => part.type === "year")!.value.padStart(4, "0")
  const month = parts.find(part => part.type === "month")!.value
  const day = parts.find(part => part.type === "day")!.value
  return `${year}-${month}-${day}`
}

/** Shift a YYYY-MM-DD calendar day by a whole number of days. */
export function shiftCalendarDay(day: string, deltaDays: number): string {
  const parsed = parseCalendarDay(day)
  if (!parsed) return day
  parsed.setUTCDate(parsed.getUTCDate() + deltaDays)
  return parsed.toISOString().slice(0, 10)
}
