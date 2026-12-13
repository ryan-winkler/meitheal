import type { Client, Transaction } from "@libsql/client"

type Launch = { mode: "local" | "ha" | "standalone", authority: string } | null
export const SUPERVISOR_ADDRESS: string
export function launchAuthority(): Promise<Launch>
export function protectsIdentityHeaders(version: unknown): boolean
export function checkInstallation(db: Client | Transaction, launch: Launch, options?: { enroll?: boolean; required?: boolean }): Promise<void>
export function verifyInstallation(dbUrl: string): Promise<void>
