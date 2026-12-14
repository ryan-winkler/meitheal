import type { Transaction } from "@libsql/client"

export function pairedHomeAssistant(): { origin: string, clientId: string, issuer: string, epoch: string } | null
export function reconcileSignIn(tx: Transaction, provider: {
  issuer: string, clientId: string, clientSecret: string
} | null, only: boolean): Promise<string | null>
export function reconcileHostSignIn(tx: Transaction): Promise<string | null>
