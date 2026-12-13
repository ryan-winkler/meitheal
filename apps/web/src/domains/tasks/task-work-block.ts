import { isClosedStatus } from "../../lib/status-config"

export interface TaskWorkBlock {
  start: string
  end: string
}

export const WORK_BLOCK_MAX_MINUTES = 1440

function canonicalInstant(value: unknown): number {
  if (typeof value !== "string" || !/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/.test(value)) return NaN
  const instant = new Date(value)
  const epoch = instant.getTime()
  return Number.isFinite(epoch) && instant.toISOString() === value ? epoch : NaN
}

/** A single work interval measured in elapsed minutes, independent of the task deadline. */
export function parseTaskWorkBlock(start: unknown, end: unknown): TaskWorkBlock | null {
  if (typeof start !== "string" || typeof end !== "string") return null
  const minutes = (canonicalInstant(end) - canonicalInstant(start)) / 60_000
  return minutes >= 1 && minutes <= WORK_BLOCK_MAX_MINUTES ? { start, end } : null
}

export function isWorkBlockEligible(task: {
  status: string
  deferred_at?: number | string | null
  task_kind?: string | null
}): boolean {
  return task.deferred_at == null && task.task_kind !== "calendar_event" && !isClosedStatus(task.status.toLowerCase())
}
