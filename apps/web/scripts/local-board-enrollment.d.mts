import type { Client } from "@libsql/client"

export function enrollOperatorBoards(tx: Pick<Client, "execute">): Promise<string>
export function eligibleLocalBoardAccounts(tx: Pick<Client, "execute">): Promise<string[]>
export function canDisableBoardOwner(tx: Pick<Client, "execute">, accountId: string): Promise<boolean>
export function adoptOperatorReactions(tx: Pick<Client, "execute">, owner: string): Promise<boolean>
