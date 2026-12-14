export function validCalendarInterval(value: unknown): value is number {
  return typeof value === "number" && Number.isSafeInteger(value) &&
    (value === 0 || (value >= 60_000 && value <= 2_147_483_647))
}

export function savedCalendarInterval(raw: unknown): number {
  const saved = typeof raw === "string" && /^\d+$/.test(raw) ? Number(raw) : raw
  // Older releases allowed positive intervals below the current one-minute minimum.
  return validCalendarInterval(saved) ? saved :
    typeof saved === "number" && Number.isFinite(saved) && saved > 0
      ? Math.min(2_147_483_647, Math.max(60_000, Math.trunc(saved)))
      : 300_000
}
