import { createHash } from "node:crypto"

export function commentOwnerKey(kind: "automation" | "home-assistant" | "local", id: string): string {
  return createHash("sha256").update(`comment-owner:${kind}:${id}`).digest("hex")
}
