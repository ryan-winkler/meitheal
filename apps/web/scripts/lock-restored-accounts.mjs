// Startup snapshots and offline restore use the same rule. A restored household
// keeps its people and Board grants but cannot reuse superseded proof of identity.
export const lockRestoredAccounts = [
  "DELETE FROM local_sessions",
  "DELETE FROM local_codes",
  // Retain the registration fingerprint so recovery cannot silently drop provider-only mode.
  "UPDATE local_identities SET suspended = 1",
  "UPDATE local_accounts SET password_hash = NULL, auth_version = auth_version + 1",
  `INSERT INTO local_account_events(action, actor_id, handle, created_at)
    SELECT 'restore_locked', NULL, handle, unixepoch() * 1000 FROM local_accounts`,
]
