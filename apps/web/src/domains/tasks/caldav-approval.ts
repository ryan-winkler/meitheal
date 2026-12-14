import { randomUUID } from "node:crypto"
import type { Client } from "@libsql/client"
import { validCalendarInterval } from "../../lib/calendar-interval"
import { calDAVCollectionId } from "../../lib/caldav-collection-id"
import { retainCalendarSeries } from "./calendar-series"
import { principalProof, validateBoardScope, type BoardScope } from "./board-scope"
import { readWorkDestinations, selectWorkBinding, type WorkBinding } from "./integration-destinations"
import { changeBoardGrants } from "./persistence/board-grant-fence"
import { SettingsRepository } from "./persistence/settings-repository"

type CalDAVApproval = { intervalMs: number, collections: string[] }
const approvalKey = (binding: WorkBinding) => `caldav:approval:${binding.id}`

function validApproval(value: unknown): value is CalDAVApproval {
  if (!value || typeof value !== "object") return false
  const { intervalMs, collections } = value as Partial<CalDAVApproval>
  return validCalendarInterval(intervalMs) && Array.isArray(collections) &&
    collections.length > 0 && collections.length <= 100 && new Set(collections).size === collections.length &&
    collections.every(id => typeof id === "string" && /^[a-f0-9]{64}$/.test(id))
}

/** A credentials change, Board edit or replacement receiver invalidates the old choice. */
export async function readCalDAVApproval(db: Client, binding: WorkBinding): Promise<CalDAVApproval | null> {
  const key = approvalKey(binding)
  const value = (await new SettingsRepository(db).getByKeys([key]))[key]
  return validApproval(value) && "generation" in value && value.generation === binding.generation ? value : null
}

/** A display name is insufficient to identify a collection after an upgrade. */
export async function approvedSeriesCollection(db: Pick<Client, "execute" | "batch">, binding: WorkBinding, path: string) {
  if (!path.startsWith("/") || binding.sourceId !== "configured-caldav") return false
  const key = approvalKey(binding)
  const saved = await new SettingsRepository(db).getByKeys([key, "caldav_url"])
  const approval = saved[key]
  if (!validApproval(approval) || !("generation" in approval) || approval.generation !== binding.generation ||
    typeof saved.caldav_url !== "string") return false
  try {
    const base = new URL(saved.caldav_url)
    const target = new URL(path, base)
    return target.origin === base.origin && target.pathname === path && approval.collections.includes(calDAVCollectionId(target))
  } catch { return false }
}

/** Rotate just this receiver. In-flight writers must present the new generation before committing. */
export async function saveCalDAVApproval(db: Client, scope: BoardScope, expected: WorkBinding,
  approval: CalDAVApproval | null): Promise<boolean> {
  if (!principalProof(scope.principal)?.administrator || (approval && !validApproval(approval))) return false
  const result = await changeBoardGrants(db, scope.principal, async tx => {
    const current = await readWorkDestinations(tx)
    const binding = selectWorkBinding(current, expected.id, expected.generation)
    if (!current || !binding || binding.integration !== "caldav" || binding.sourceId !== "configured-caldav" ||
      binding.purpose !== "calendar.sync" || binding.destination.boardId !== scope.boardId ||
      !(await validateBoardScope(scope, tx, { resource: "board", action: "manage" })).ok) return { unchanged: false }
    if (approval) {
      const previous = (await new SettingsRepository(tx).getByKey(approvalKey(binding)))?.value
      // An upgraded installation has no approval yet. Bridge only the current generation.
      if (previous === undefined || (validApproval(previous) && "generation" in previous &&
        previous.generation === binding.generation && previous.collections.length === approval.collections.length &&
        approval.collections.every(id => previous.collections.includes(id)))) await retainCalendarSeries(tx, binding)
    }
    const generation = binding.generation + 1
    const next = {
      ...current, revision: randomUUID(),
      bindings: current.bindings.map(item => item.id === binding.id ? { ...item, generation } : item),
    }
    await tx.execute({
      sql: "UPDATE settings SET value=?,updated_at=? WHERE key='work-destinations'",
      args: [JSON.stringify(next), Date.now()],
    })
    if (approval) {
      await tx.execute({
        sql: "INSERT INTO settings(key,value,updated_at) VALUES(?,?,?) ON CONFLICT(key) DO UPDATE SET value=excluded.value,updated_at=excluded.updated_at",
        args: [approvalKey(binding), JSON.stringify({ ...approval, generation }), Date.now()],
      })
    } else {
      await tx.execute({ sql: "DELETE FROM settings WHERE key=?", args: [approvalKey(binding)] })
    }
    return { next: true }
  })
  return result.status === "committed"
}
