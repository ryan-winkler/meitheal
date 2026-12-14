import { createHash } from "node:crypto"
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
  const checkRetirements = action === "check-retirements" && confirmation === undefined &&
    (input === undefined || /^[a-f0-9]{64}$/.test(input))
  const review = action === "review" && input === undefined && confirmation === undefined
  const setup = action === "setup" && input && confirmation === "--adopt-operator-boards"
  const clearDisabled = action === "clear-disabled-password" && input && !confirmation
  const recover = action === "recover" && input && !confirmation
  const issuer = confirmation?.startsWith("--issuer=") ? confirmation.slice("--issuer=".length) : ""
  const home = issuer.startsWith("ha+https://") && URL.canParse(issuer.slice(3)) &&
    new URL(issuer.slice(3)).origin === issuer.slice(3)
  const validIssuer = home || (issuer.startsWith("https://") && URL.canParse(issuer))
  const retire = action === "retire-link" && input && validIssuer
  const replace = action === "replace-link" && input && validIssuer && providerOnly()
  const lock = action === "lock-restored" && input === "--invalidate-logins" && !confirmation
  if (extra.length || !(checkRetirements || review || clearDisabled || setup || recover || retire || replace || lock)) {
    throw new Error("Use check-retirements [SHA256], review, clear-disabled-password HANDLE, setup HANDLE --adopt-operator-boards, recover HANDLE, retire-link HANDLE --issuer=ISSUER, replace-link HANDLE --issuer=ISSUER or lock-restored --invalidate-logins.")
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
      if (checkRetirements) {
        const { rows } = await tx.execute(`SELECT issuer, subject FROM local_identities
          WHERE account_id IS NULL ORDER BY issuer, subject`)
        const retired = rows.map(row => [row.issuer, row.subject])
        const digest = createHash("sha256").update(JSON.stringify(retired)).digest("hex")
        if (input && input !== digest) throw new Error("Retired logins differ. Keep access closed and select a current copy.")
        console.log(digest)
        return null
      }
      if (review) {
        const { rows } = await tx.execute(`SELECT handle, disabled_at IS NOT NULL AS disabled,
          COALESCE(password_hash LIKE 'scrypt-v1:%', 0) AS password_retained
          FROM local_accounts ORDER BY handle`)
        console.log(JSON.stringify(rows))
        return null
      }
      if (clearDisabled) {
        const handle = localHandle(input)
        const { rows: [person] } = await tx.execute({
          sql: `UPDATE local_accounts SET password_hash = NULL
            WHERE handle = ? AND disabled_at IS NOT NULL AND password_hash LIKE 'scrypt-v1:%' RETURNING id`,
          args: [handle],
        })
        if (!person) throw new Error("Check that the account is disabled and has a retained password.")
        await revokeAccountAccess(tx, person.id)
        await recordAccountEvent(tx, "disabled_password_cleared", null, handle)
        return null
      }
      if (lock) {
        await tx.batch(lockRestoredAccounts)
        return null
      }
      // An offline command must never suspend live links as a side effect of missing settings.
      const { rows: [registration] } = await tx.execute("SELECT client_id FROM local_identity_provider")
      if (String(registration?.client_id).startsWith("oidc-only:") !== providerOnly()) {
        throw new Error("Restart with the intended sign-in policy before issuing a code.")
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
          args: [target.id, issuer, target.id, Number(Boolean(replace)), Number(Boolean(replace))],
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
