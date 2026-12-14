import { mkdir } from "node:fs/promises"
import path from "node:path"
import { openDatabaseForStartup, withStartupWriteTransaction } from "./database-client.mjs"
import { reconcileHostSignIn } from "./sign-in-policy.mjs"
import { checkInstallation, launchAuthority } from "./installation.mjs"
import { autoBackupDb } from "./startup-backup.mjs"
import { applyStartupBoardSchema, validateStartupTaskSchema } from "./task-schema-startup.mjs"
import { finalizeStartupBoardGrant } from "./board-grant-journal.mjs"

const dbUrl = process.env.MEITHEAL_DB_URL ?? "file:./.data/meitheal.db"
const checkOnly = process.argv.includes("--check")

async function main() {
  const launch = await launchAuthority()
  if (!checkOnly && dbUrl.startsWith("file:")) {
    await mkdir(path.dirname(path.resolve(dbUrl.slice("file:".length))), { recursive: true })
  }
  const client = await openDatabaseForStartup(dbUrl, { readOnly: checkOnly, markerPath: process.env.MEITHEAL_BOARD_GRANT_PATH })
  try {
    await checkInstallation(client, launch, { required: checkOnly && !!launch })
    if (checkOnly) {
      const tx = await client.transaction("read")
      try {
        await validateStartupTaskSchema(tx)
      } finally {
        tx.close()
      }
      console.log("Migration check passed (no pending migrations).")
      return
    }

    await autoBackupDb(client)
    let initialRevision = null
    const applied = await withStartupWriteTransaction(client, async tx => {
      await checkInstallation(tx, launch)
      const result = await applyStartupBoardSchema(client, tx)
      if (!result.pending.length) await checkInstallation(tx, launch, { enroll: true })
      if (!result.pending.length && launch?.mode === "standalone") await reconcileHostSignIn(tx)
      initialRevision = result.revision
      return result
    })
    await finalizeStartupBoardGrant(client, initialRevision)
    for (const file of applied.applied) console.log(`Applied migration: ${file}`)
    if (applied.state === "continuity_locked") console.log(`Current continuity verification required; pending: ${applied.pending.join(", ") || "authority marker"}. Governed work remains locked.`)
    else if (applied.applied.length === 0) console.log("No migrations to apply.")
  } finally {
    client.close()
  }
}

try {
  await main()
} catch (error) {
  console.error(error)
  process.exitCode = 1
}
