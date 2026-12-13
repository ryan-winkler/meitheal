/** The packaged launchers always set a mode. Keep source development isolated. */
export function installationMode() {
  const { MEITHEAL_MODE: mode, SUPERVISOR_TOKEN: token, MEITHEAL_ORIGIN: origin } = process.env
  if (mode === "ha" && token?.trim() && !origin) return "ha"
  if (mode === "standalone" && !token) {
    const origin = standaloneOrigin()
    if (providerOnly() && (!origin.startsWith("https:") || !configuredProvider())) {
      throw new Error("Check the HTTPS origin, OpenID Connect issuer, client ID and secret before starting provider sign-in.")
    }
    return "standalone"
  }
  if (mode === "local" && !token && !origin) return "local"
  if (mode === undefined && !origin) return token ? "ha" : "local"
  throw new Error("Check the installation mode, Supervisor access and direct sign-in address.")
}

export function standaloneOrigin() {
  const raw = process.env.MEITHEAL_ORIGIN ?? ""
  if (URL.canParse(raw)) {
    const { origin, protocol, hostname } = new URL(raw)
    const loopback = hostname === "127.0.0.1" || hostname === "localhost" || hostname === "[::1]"
    if ((protocol === "https:" || (loopback && protocol === "http:")) &&
        (raw === origin || raw === origin + "/")) return origin
  }
  throw new Error("Set MEITHEAL_ORIGIN to an HTTPS origin without a path. Only loopback permits HTTP.")
}

// Configuring an identity provider delegates all credentials unless the host explicitly opts into both methods.
export function providerOnly() {
  const { MEITHEAL_OIDC_ONLY: policy, MEITHEAL_OIDC_ISSUER: issuer,
    MEITHEAL_OIDC_CLIENT_ID: id, MEITHEAL_OIDC_CLIENT_SECRET: secret } = process.env
  if (policy === undefined) return Boolean(issuer || id || secret)
  if (policy !== "true" && policy !== "false") throw new Error("Set MEITHEAL_OIDC_ONLY to true or false.")
  return policy === "true"
}

export function configuredProvider() {
  const { MEITHEAL_OIDC_ISSUER: issuer, MEITHEAL_OIDC_CLIENT_ID: clientId, MEITHEAL_OIDC_CLIENT_SECRET: secret } = process.env
  if (!issuer || /[?#\s]/.test(issuer) || !clientId?.trim() || !secret?.trim() || !URL.canParse(issuer)) return null
  const url = new URL(issuer)
  if (url.protocol !== "https:" || url.username || url.password) return null
  return { issuer, clientId, label: process.env.MEITHEAL_OIDC_NAME?.trim().slice(0, 60) || "OpenID Connect" }
}
