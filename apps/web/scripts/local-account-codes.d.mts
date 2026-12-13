import type { Client, Transaction } from "@libsql/client"

type IssuedCode = { code: string, expiresAt: number }

export class LocalAccountError extends Error {
  constructor(code: string)
  readonly code: string
}
export function localHandle(value: string): string
export function codeDigest(code: string): string
export function accountWrite<T>(db: Client, operation: (tx: Transaction) => Promise<T>): Promise<T>
export function recordAccountEvent(tx: Transaction, action: string, actorId: string | null, handle: string): Promise<void>
export function revokeAccountAccess(tx: Transaction, accountId: string): Promise<void>
export function issueCode(tx: Transaction, purpose: "invite", handle: string, issuerId: string): Promise<IssuedCode>
export function startRecovery(tx: Transaction, accountId: string, handle: string, issuerId: string): Promise<IssuedCode>
