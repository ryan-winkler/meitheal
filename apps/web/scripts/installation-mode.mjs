/** The packaged launchers always set a mode. Keep source development isolated. */
export function installationMode() {
  const { MEITHEAL_MODE: mode, SUPERVISOR_TOKEN: token, MEITHEAL_ORIGIN: origin } = process.env
  if (mode === "ha" && token?.trim() && !origin) return "ha"
  if (mode === "standalone" && !token) {
    standaloneOrigin()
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
