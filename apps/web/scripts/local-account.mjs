import { boardGrantStillCurrent, databaseRevision, getBoardGrantPath } from "./board-grant-journal.mjs"
import { openDatabaseForStartup } from "./database-client.mjs"
import { providerOnly } from "./installation-mode.mjs"
import { checkInstallation, launchAuthority, verifyInstallation } from "./installation.mjs"
import { accountWrite, issueCode, localHandle, recordAccountEvent, revokeAccountAccess, startRecovery } from "./local-account-codes.mjs"
import { enrollOperatorBoards } from "./local-board-enrollment.mjs"
import { lockRestoredAccounts } from "./lock-restored-accounts.mjs"
import { validateStartupTaskSchema } from "./task-schema-startup.mjs"

async function run() {
  const [action, input, confirmation, ...extra] = process.argv.slice(2)
  const setup = action === "setup" && input && confirmation === "--adopt-operator-boards"
  const recover = action === "recover" && input && !confirmation
  const retire = action === "retire-link" && input && confirmation?.startsWith("--issuer=https://")
  const replace = action === "replace-link" && input && confirmation?.startsWith("--issuer=https://") && providerOnly()
  const lock = action === "lock-restored" && input === "--invalidate-logins" && !confirmation
  if (extra.length || !(setup || recover || retire || replace || lock)) {
    throw new Error("Use setup HANDLE --adopt-operator-boards, recover HANDLE, retire-link HANDLE --issuer=ISSUER, replace-link HANDLE --issuer=ISSUER or lock-restored --invalidate-logins.")
  }
  const dbUrl = process.env.MEITHEAL_DB_URL
  if (!dbUrl?.startsWith("file:")) throw new Error("Set MEITHEAL_DB_URL to the installed database.")
  await verifyInstallation(dbUrl)
  const launch = await launchAuthority()
  const db = await openDatabaseForStartup(dbUrl, { markerPath: process.env.MEITHEAL_BOARD_GRANT_PATH })
  try {
    const result = await accountWrite(db, async tx => {
      await checkInstallation(tx, launch, { required: true })
      await validateStartupTaskSchema(tx)
      const revision = await databaseRevision(tx)
      if (!revision || !await boardGrantStillCurrent(tx, revision, getBoardGrantPath(db))) {
        throw new Error("Verify the current Board grant marker before account setup or recovery.")
      }
      if (lock) {
        await tx.batch(lockRestoredAccounts)
        return null
      }
      const handle = localHandle(input)
      if (setup) {
        await enrollOperatorBoards(tx)
        await tx.execute("DELETE FROM local_codes WHERE purpose = 'setup'")
        return issueCode(tx, "setup", handle, null)
      }
      const { rows: [target] } = await tx.execute({
        sql: "SELECT id FROM local_accounts WHERE handle = ? AND disabled_at IS NULL", args: [handle],
      })
      if (!target) throw new Error("Check the handle. Only enabled accounts can be recovered.")
      if (retire || replace) {
        // Keep the unique issuer and subject reserved after retiring a lost login.
        const removed = await tx.execute({
          sql: `UPDATE local_identities SET account_id = NULL
            WHERE account_id = ? AND issuer = ? AND suspended = 1
              AND EXISTS (SELECT 1 FROM local_accounts WHERE id = ? AND
                ((? = 0 AND password_hash LIKE 'scrypt-v1:%') OR (? = 1 AND password_hash IS NULL)))`,
          args: [target.id, confirmation.slice("--issuer=".length), target.id, Number(Boolean(replace)), Number(Boolean(replace))],
        })
        if (!removed.rowsAffected) throw new Error(replace
          ? "Run recover first. Leave its code unused and check the issuer. Use only the new code from replace-link."
          : "Complete recovery and check the exact issuer of the suspended sign-in.")
        await recordAccountEvent(tx, "identity_retired", null, handle)
        if (replace) return startRecovery(tx, target.id, handle, null)
        await revokeAccountAccess(tx, target.id)
        return null
      }
      return startRecovery(tx, target.id, handle, null)
    })
    if (result) console.log(result.code)
  } finally { db.close() }
}

try {
  await run()
} catch (error) {
  console.error(error.message)
  process.exitCode = 1
}
