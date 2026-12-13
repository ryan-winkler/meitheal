import type { Client } from "@libsql/client"

export function enrollOperatorBoards(tx: Pick<Client, "execute">): Promise<string>
export function canDisableBoardOwner(tx: Pick<Client, "execute">, accountId: string): Promise<boolean>
