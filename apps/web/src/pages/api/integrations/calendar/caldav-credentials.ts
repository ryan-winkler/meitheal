import { verifiedBoardRequestPrincipal } from "@lib/board-request-context"
import { boardScopeErrorResponse } from "@lib/board-http"
import { currentSettingsAccess } from "@lib/current-settings-access"
/**
 * CalDAV Credentials API — Encrypted credential management
 *
 * POST — save/test CalDAV credentials
 * GET  — check if credentials exist (never returns password)
 * DELETE — remove credentials
 *
 * Passwords are encrypted at rest using AES-256-GCM. The key is derived from
 * SUPERVISOR_TOKEN or HA_TOKEN when one is set (unchanged, so existing
 * ciphertexts keep decrypting). Without either, a random per-install key is
 * atomically initialized beside the local database with owner-only permissions,
 * and credentials saved by older releases with the legacy fallback key are
 * migrated in-place on first read.
 *
 * @domain calendar
 * @bounded-context integration
 */
import { createCipheriv, createDecipheriv, randomBytes, scryptSync, timingSafeEqual } from "node:crypto"
import { closeSync, fsyncSync, linkSync, mkdirSync, openSync, readFileSync, unlinkSync, writeFileSync } from "node:fs"
import { homedir } from "node:os"
import path from "node:path"
import type { APIRoute } from "astro"
import { readCalDAVProfile, stopCalDAVSync, testConnection, validateCalDAVUrl } from "@domains/calendar"
import { ensureSchema, getLocalDataDirectory, getPersistenceClient, prepareWorkIntegrationSettings, SettingsRepository, saveWorkIntegrationSettings } from "@domains/tasks"
import { logApiError, logApiWarn } from "../../../../lib/api-logger"
import { requireSystemSettingsAdmin } from "../../../../lib/settings-security"

// ─── Encryption Helpers ─────────────────────────────────────────────

const ALGO = "aes-256-gcm"
const IV_LEN = 16
const TAG_LEN = 16
const KEY_FILE = "caldav-credentials.key"

// Pre-0.0.2 public fallback KDF input ("meitheal-dev-fallback-key" in hex),
// retained strictly for one-time decryption + automatic re-encryption migration.
const LEGACY_KDF_INPUT_HEX = "6d6569746865616c2d6465762d66616c6c6261636b2d6b6579"

function isErrnoCode(err: unknown, code: string): boolean {
  return err instanceof Error && "code" in err && err.code === code
}

function parseKeyHex(raw: string, file: string): Buffer {
  const trimmed = raw.trim()
  if (!/^[0-9a-f]{64}$/i.test(trimmed)) {
    throw new Error(`${file} is not a 32-byte hex key`)
  }
  return Buffer.from(trimmed, "hex")
}

function resolveCredentialKeyDirectory(): string | null {
  const explicitDir = process.env.MEITHEAL_DATA_DIR?.trim()
  if (explicitDir) return explicitDir
  const localDir = getLocalDataDirectory()
  if (localDir) return localDir
  const rawDbUrl = (process.env.MEITHEAL_DB_URL ?? "").trim()
  if (rawDbUrl && !/^(?:file:|:memory:)/i.test(rawDbUrl)) {
    return path.join(homedir(), ".local", "share", "meitheal")
  }
  return null
}

function fsyncDirectoryBestEffort(directory: string): void {
  try {
    const dirFd = openSync(directory, "r")
    try {
      fsyncSync(dirFd)
    } finally {
      closeSync(dirFd)
    }
  } catch {
    // Some container/virtual filesystems do not support directory fsync.
  }
}

/**
 * Read the per-install key, or atomically initialize it (0600) via a private
 * temporary file + hard link so concurrent callers and interrupted writes
 * never overwrite or expose a partial key.
 */
function installKey(readOnly = false): Buffer {
  const directory = resolveCredentialKeyDirectory()
  if (!directory) {
    throw new Error("CalDAV credentials need SUPERVISOR_TOKEN, HA_TOKEN or a local database directory for their encryption key")
  }
  const file = path.join(directory, KEY_FILE)
  try {
    return parseKeyHex(readFileSync(file, "utf8"), file)
  } catch (err) {
    if (readOnly || !isErrnoCode(err, "ENOENT")) throw err
  }

  mkdirSync(directory, { recursive: true })
  const tmpFile = path.join(directory, `${KEY_FILE}.${process.pid}.${randomBytes(6).toString("hex")}.tmp`)
  const fd = openSync(tmpFile, "wx", 0o600)
  try {
    writeFileSync(fd, randomBytes(32).toString("hex"), "utf8")
    fsyncSync(fd)
  } finally {
    closeSync(fd)
  }
  let published = false
  try {
    linkSync(tmpFile, file)
    published = true
  } catch (err) {
    if (!isErrnoCode(err, "EEXIST")) throw err
  } finally {
    try {
      unlinkSync(tmpFile)
    } catch {
      // Best-effort cleanup of the private temporary file.
    }
  }
  if (published) {
    fsyncDirectoryBestEffort(directory)
  }
  return parseKeyHex(readFileSync(file, "utf8"), file)
}

function hasHaToken(): boolean {
  return Boolean(process.env.SUPERVISOR_TOKEN || process.env.HA_TOKEN)
}

/** The 32-byte AES key for CalDAV passwords. */
function deriveKey(readOnly = false): Buffer {
  const token = process.env.SUPERVISOR_TOKEN || process.env.HA_TOKEN
  return token ? scryptSync(token, "meitheal-caldav-salt", 32) : installKey(readOnly)
}

function deriveLegacyMigrationKey(): Buffer {
  return scryptSync(Buffer.from(LEGACY_KDF_INPUT_HEX, "hex"), "meitheal-caldav-salt", 32)
}

function encryptWithKey(plaintext: string, key: Buffer): string {
  const iv = randomBytes(IV_LEN)
  const cipher = createCipheriv(ALGO, key, iv)
  const encrypted = Buffer.concat([cipher.update(plaintext, "utf8"), cipher.final()])
  const tag = cipher.getAuthTag()
  // Format: base64(iv + tag + ciphertext)
  return Buffer.concat([iv, tag, encrypted]).toString("base64")
}

function decryptWithKey(encoded: string, key: Buffer): string {
  const trimmed = encoded.trim()
  const normalized = trimmed.startsWith('"') && trimmed.endsWith('"') && trimmed.length >= 2
    ? trimmed.slice(1, -1)
    : trimmed
  const raw = Buffer.from(normalized, "base64")
  if (raw.length < IV_LEN + TAG_LEN) {
    throw new Error("Truncated CalDAV ciphertext")
  }
  const iv = raw.subarray(0, IV_LEN)
  const tag = raw.subarray(IV_LEN, IV_LEN + TAG_LEN)
  const ciphertext = raw.subarray(IV_LEN + TAG_LEN)
  const decipher = createDecipheriv(ALGO, key, iv, { authTagLength: TAG_LEN })
  decipher.setAuthTag(tag)
  return Buffer.concat([decipher.update(ciphertext), decipher.final()]).toString("utf8")
}

async function migrateLegacyStoredPassword(legacyEncoded: string, reencrypted: string): Promise<boolean> {
  const result = await getPersistenceClient().execute({
    sql: "UPDATE settings SET value = ?, updated_at = ? WHERE key = 'caldav_password_enc' AND (value = ? OR value = ?)",
    args: [reencrypted, Date.now(), legacyEncoded, JSON.stringify(legacyEncoded)],
  })
  return result.rowsAffected === 1
}

function readPassword(encoded: string, primaryKey: Buffer | undefined) {
  if (primaryKey) {
    try {
      return { value: decryptWithKey(encoded, primaryKey), legacy: false }
    } catch {
      // Only a standalone install can have an old local profile.
    }
  }
  if (!hasHaToken()) {
    try {
      return { value: decryptWithKey(encoded, deriveLegacyMigrationKey()), legacy: true }
    } catch {
      // Fall through to the recovery instructions.
    }
  }
  throw new Error("The saved CalDAV password cannot be decrypted with this install's key. Please enter it again in Settings → Integrations")
}

/** @internal — Plan time must never create a key or migrate saved credentials. */
export function decryptCalDAVPassword(encoded: string, options: { readOnly?: boolean } = {}): string {
  let key: Buffer | undefined
  try {
    key = deriveKey(options.readOnly)
  } catch (error) {
    if (!options.readOnly || hasHaToken() || !isErrnoCode(error, "ENOENT")) throw error
  }
  const saved = readPassword(encoded, key)
  if (saved.legacy && key && !options.readOnly) {
    void migrateLegacyStoredPassword(encoded, encryptWithKey(saved.value, key)).catch(() => {
      logApiWarn("caldav-credentials", "Failed to persist migrated CalDAV credential. Will retry on next read")
    })
  }
  return saved.value
}

// Comparing a save must never migrate credentials before the writer checks the approval.
function passwordMatch(encoded: string, password: string, key: Buffer): "current" | "legacy" | null {
  try {
    const stored = readPassword(encoded, key)
    const saved = Buffer.from(stored.value, "utf8")
    const submitted = Buffer.from(password, "utf8")
    const expected = Buffer.alloc(submitted.length)
    saved.copy(expected)
    if (!timingSafeEqual(expected, submitted) || saved.length !== submitted.length) return null
    return stored.legacy ? "legacy" : "current"
  } catch {
    // A replacement password can recover a profile encrypted with a lost key.
    return null
  }
}

// ─── CalDAV Settings Keys ───────────────────────────────────────────

const CALDAV_KEYS = ["caldav_url", "caldav_username", "caldav_password_enc"] as const

// ─── API Routes ─────────────────────────────────────────────────────

/**
 * GET — check if CalDAV credentials are configured
 * Returns { configured: boolean, url?: string, username?: string }
 * NEVER returns the password.
 */
export const GET: APIRoute = async ({ locals, request }) => {
  const denied = requireSystemSettingsAdmin(request, locals)
  if (denied) return denied
  const access = await currentSettingsAccess(request, locals, true)
  if (access instanceof Response) return access
  try {
    await ensureSchema()
    const repo = new SettingsRepository(getPersistenceClient())
    await repo.ensureSettingsTable()

    const profile = await readCalDAVProfile()
    return new Response(JSON.stringify({
      ok: true,
      configured: profile !== null,
      url: profile?.url ?? null,
      username: profile?.username ?? null,
    }), { status: 200, headers: { "Content-Type": "application/json", "Cache-Control": "private, no-store" } })
  } catch (err) {
    logApiError("caldav-credentials", "GET failed", err)
    return new Response(
      JSON.stringify({ ok: false, error: "Internal server error" }),
      { status: 500, headers: { "Content-Type": "application/json" } },
    )
  }
}

/**
 * POST — save or test CalDAV credentials
 * Body: { action: "save" | "test", url, username, password }
 */
export const POST: APIRoute = async ({ locals, request }) => {
  const denied = requireSystemSettingsAdmin(request, locals)
  if (denied) return denied
  const access = await currentSettingsAccess(request, locals, true)
  if (access instanceof Response) return access
  try {
    let body: { action?: "save" | "test"; url?: string; username?: string; password?: string }
    try {
      body = await request.json()
    } catch {
      return new Response(
        JSON.stringify({ ok: false, error: "Invalid JSON body" }),
        { status: 400, headers: { "Content-Type": "application/json" } },
      )
    }

    if (!body || typeof body !== "object") return Response.json({ ok: false, error: "Enter a CalDAV profile." }, { status: 400 })
    const { url, username, password } = body
    if (typeof url !== "string" || typeof username !== "string" || typeof password !== "string" || !url || !username || !password) {
      return new Response(
        JSON.stringify({ ok: false, error: "url, username, and password are required" }),
        { status: 400, headers: { "Content-Type": "application/json" } },
      )
    }

    const validation = validateCalDAVUrl(url)
    if (!validation.valid) return Response.json({ ok: false, error: validation.error }, { status: 400 })
    const action = body.action ?? "save"

    if (action !== "test" && action !== "save") return Response.json({ ok: false, error: "Choose save or test." }, { status: 400 })
    if (action === "test") {
      const result = await testConnection({ url, username, password })
      return new Response(JSON.stringify(result), {
        status: 200, headers: { "Content-Type": "application/json" },
      })
    }

    await ensureSchema()
    const db = getPersistenceClient()
    await new SettingsRepository(db).ensureSettingsTable()
    const deniedSave = () => Response.json({
      ok: false, error: "Review management access for every CalDAV destination Board before changing this profile.",
    }, { status: 409, headers: { "Cache-Control": "private, no-store" } })
    const principal = await verifiedBoardRequestPrincipal({ request, locals }, true)
    if (!principal) return deniedSave()
    const approval = await prepareWorkIntegrationSettings(db, principal, CALDAV_KEYS)
    if (!approval) return deniedSave()

    // A fresh IV changes ciphertext even for an identical password. Preserve the exact bytes
    // only after verification. The writer rechecks the approved profile and all Board grants.
    const saved = await readCalDAVProfile()
    const key = deriveKey()
    const match = saved?.url === url && saved.username === username ? passwordMatch(saved.encrypted, password, key) : null
    if (!await saveWorkIntegrationSettings(db, principal, [
      { key: "caldav_url", value: url },
      { key: "caldav_username", value: username },
      { key: "caldav_password_enc", value: saved && match ? saved.encrypted : encryptWithKey(password, key) },
    ], approval)) return deniedSave()

    // A key upgrade preserves source identity. The conditional write cannot replace a newer credential.
    if (saved && match === "legacy" && !await migrateLegacyStoredPassword(saved.encrypted, encryptWithKey(password, key))) {
      return deniedSave()
    }
    if (!match) stopCalDAVSync()
    return new Response(JSON.stringify({
      ok: true, message: "CalDAV credentials saved securely",
    }), { status: 200, headers: { "Content-Type": "application/json", "Cache-Control": "private, no-store" } })
  } catch (err) {
    const failure = boardScopeErrorResponse(err)
    if (failure) return failure
    logApiError("caldav-credentials", "POST failed", err)
    return new Response(
      JSON.stringify({ ok: false, error: "Internal server error" }),
      { status: 500, headers: { "Content-Type": "application/json" } },
    )
  }
}

/**
 * DELETE — remove CalDAV credentials
 */
export const DELETE: APIRoute = async ({ locals, request }) => {
  const denied = requireSystemSettingsAdmin(request, locals)
  if (denied) return denied
  const access = await currentSettingsAccess(request, locals, true)
  if (access instanceof Response) return access
  try {
    await ensureSchema()
    const repo = new SettingsRepository(getPersistenceClient())
    await repo.ensureSettingsTable()

    const principal = await verifiedBoardRequestPrincipal({ request, locals }, true)
    if (!principal || !await saveWorkIntegrationSettings(getPersistenceClient(), principal, CALDAV_KEYS.map(key => ({ key, value: "" })))) {
      return Response.json({ ok: false, error: "Review management access for every CalDAV destination Board before removing this profile." }, { status: 409 })
    }

    stopCalDAVSync()
    return new Response(JSON.stringify({
      ok: true, message: "CalDAV credentials removed",
    }), { status: 200, headers: { "Content-Type": "application/json", "Cache-Control": "private, no-store" } })
  } catch (err) {
    logApiError("caldav-credentials", "DELETE failed", err)
    return new Response(
      JSON.stringify({ ok: false, error: "Internal server error" }),
      { status: 500, headers: { "Content-Type": "application/json" } },
    )
  }
}
