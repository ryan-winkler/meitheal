import type { Client, Transaction } from "@libsql/client"

export const LOCAL_ACCOUNTS_SCHEMA_VERSION: number
export const LOCAL_ACCOUNTS_MIGRATION: string

export function readLocalAccountsMigrationState(db: Pick<Client, "execute">): Promise<boolean>
export function applyLocalAccountsMigration(tx: Transaction): Promise<boolean>
