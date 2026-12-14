import { createHash } from "node:crypto"

/** Shared by collection discovery and the check against a previous import's stable path. */
export function calDAVCollectionId(target: URL): string {
  if (target.search || target.hash) throw new Error("Choose a CalDAV collection with a stable path.")
  return createHash("sha256").update(target.href.replace(/\/+$/, "")).digest("hex")
}
