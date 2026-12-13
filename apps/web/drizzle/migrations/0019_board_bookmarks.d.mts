import type { Client, Transaction } from "@libsql/client"

export const BOARD_BOOKMARKS_SCHEMA_VERSION: number
export const BOARD_BOOKMARKS_MIGRATION: string

export function readBoardBookmarksMigrationState(db: Pick<Client, "execute">): Promise<boolean>
export function applyBoardBookmarksMigration(tx: Transaction): Promise<boolean>
export const bookmarkTriggers: Record<string, string>
