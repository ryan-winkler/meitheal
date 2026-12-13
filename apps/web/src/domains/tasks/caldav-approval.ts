import { randomUUID } from "node:crypto"
import type { Client } from "@libsql/client"
import { principalProof, validateBoardScope, type BoardScope } from "./board-scope"
import { readWorkDestinations, selectWorkBinding, type WorkBinding } from "./integration-destinations"
import { changeBoardGrants } from "./persistence/board-grant-fence"
import { SettingsRepository } from "./persistence/settings-repository"

type CalDAVApproval = { intervalMs: number, collections: string[] }
const approvalKey = (binding: WorkBinding) => `caldav:approval:${binding.id}`

export function validCalendarInterval(value: unknown): value is number {
  return typeof value === "number" && Number.isSafeInteger(value) &&
    (value === 0 || (value >= 60_000 && value <= 2_147_483_647))
}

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
