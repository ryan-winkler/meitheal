import { createHash, generateKeyPairSync, randomBytes, randomUUID, sign } from "node:crypto"
import { once } from "node:events"
import { mkdtemp, readFile, rm } from "node:fs/promises"
import { request } from "node:http"
import { createServer, type Server } from "node:https"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { expect, test } from "@playwright/test"
import { execFileSync, spawn, type ChildProcess } from "../helpers/isolated-process"
import { pairedHome } from "../helpers/paired-home"
import { standaloneHousehold, web } from "../helpers/standalone-household"

async function listen(server: Server, host: string) {
  server.listen(0, "127.0.0.1")
  await once(server, "listening")
  const address = server.address()
  if (!address || typeof address === "string") throw new Error("Missing test listener")
  return "https://" + host + ":" + address.port
}

const encode = (value: object) => Buffer.from(JSON.stringify(value)).toString("base64url")

// This spec launches a separate origin. Keep the browser's real Origin header.
test.use({ extraHTTPHeaders: {} })

for (const external of [false, true]) {
test(external ? "provider-only setup, session changes and administration require the original identity" :
  "a proven OIDC identity can use a separate browser session until the owner unlinks it", async ({ browser }) => {
  const root = await mkdtemp(join(tmpdir(), "meitheal-provider-"))
  const cert = join(root, "ca.pem")
  const key = join(root, "key.pem")
  execFileSync("openssl", ["req", "-x509", "-nodes", "-newkey", "rsa:2048", "-days", "1",
    "-subj", "/CN=localhost", "-addext", "subjectAltName=DNS:localhost,IP:127.0.0.1", "-keyout", key, "-out", cert],
    { stdio: "ignore" })
  const tls = { key: await readFile(key), cert: await readFile(cert) }
  const { privateKey, publicKey } = generateKeyPairSync("rsa", { modulusLength: 2048 })
  const client = "meitheal"
  const secret = randomBytes(32).toString("hex")
  const codes = new Map<string, URLSearchParams>()
  let port = 0
  let exchanges = 0
  let wrongClaim = ""
  const prompts: string[] = []
  const proxy = createServer(tls, (req, res) => {
    if (!port || !req.url?.startsWith("/") || req.url.startsWith("//")) {
      res.writeHead(400).end()
      return
    }
    const upstream = request({
      hostname: "127.0.0.1", port, path: req.url, method: req.method, headers: req.headers,
    }, reply => {
      res.writeHead(reply.statusCode!, reply.headers)
      reply.pipe(res)
    })
    upstream.on("error", () => res.writeHead(502).end())
    res.on("close", () => upstream.destroy())
    req.pipe(upstream)
  })
  const origin = await listen(proxy, "localhost")
  const callback = origin + "/auth/oidc/callback"
  const provider = createServer(tls, async (req, res) => {
    const json = (body: object) => res.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify(body))
    const { pathname, searchParams: params } = new URL(req.url!, issuer)
    if (pathname === "/.well-known/openid-configuration") return json({
      issuer, authorization_endpoint: issuer + "/authorize", token_endpoint: issuer + "/token", jwks_uri: issuer + "/keys",
      response_types_supported: ["code"], subject_types_supported: ["public"], id_token_signing_alg_values_supported: ["RS256"],
      code_challenge_methods_supported: ["S256"], token_endpoint_auth_methods_supported: ["client_secret_basic", "client_secret_post"],
    })
    if (pathname === "/keys") return json({ keys: [{ ...publicKey.export({ format: "jwk" }), kid: "local", use: "sig", alg: "RS256" }] })
    if (pathname === "/authorize" && params.get("client_id") === client && params.get("redirect_uri") === callback &&
      params.get("code_challenge_method") === "S256" && params.get("code_challenge") && params.get("state") &&
      params.get("nonce") && params.get("response_type") === "code" && params.get("scope")?.split(" ").includes("openid")) {
      prompts.push(params.get("prompt") ?? "")
      const code = randomUUID()
      codes.set(code, params)
      const query = new URLSearchParams({ code, state: params.get("state")! })
      return res.writeHead(302, { location: callback + "?" + query }).end()
    }
    if (pathname === "/token" && req.method === "POST") {
      let text = ""
      for await (const chunk of req) text += chunk
      const body = new URLSearchParams(text)
      const code = body.get("code") ?? ""
      const grant = codes.get(code)
      codes.delete(code)
      const basic = "Basic " + Buffer.from(client + ":" + secret).toString("base64")
      if (!grant || (req.headers.authorization !== basic && (body.get("client_id") !== client || body.get("client_secret") !== secret)) ||
        body.get("redirect_uri") !== callback || body.get("grant_type") !== "authorization_code" ||
        createHash("sha256").update(body.get("code_verifier") ?? "").digest("base64url") !== grant.get("code_challenge")) {
        return res.writeHead(400).end()
      }
      const now = Math.floor(Date.now() / 1000)
      const unsigned = encode({ alg: "RS256", kid: "local" }) + "." + encode({
        iss: issuer, aud: client, sub: "local-subject", nonce: grant.get("nonce"),
        ...(wrongClaim ? { [wrongClaim]: randomUUID() } : {}),
        auth_time: now, iat: now, exp: now + 90, name: "Alex", preferred_username: "alex",
      })
      const signature = sign("RSA-SHA256", Buffer.from(unsigned), privateKey).toString("base64url")
      exchanges++
      return json({ id_token: unsigned + "." + signature, access_token: randomUUID(), token_type: "Bearer", expires_in: 90 })
    }
    return res.writeHead(400).end()
  })
  // Separate cookie hosts even though both listeners are loopback-only.
  const issuer = await listen(provider, "127.0.0.1")
  const home = await pairedHome(tls, origin)
  const context = await browser.newContext({ ignoreHTTPSErrors: true })
  let app: ChildProcess | undefined
  let directory: string | undefined
  try {
    const local = await standaloneHousehold({
      ...home.env, MEITHEAL_ORIGIN: origin, MEITHEAL_OIDC_ISSUER: issuer, MEITHEAL_OIDC_CLIENT_ID: client,
      MEITHEAL_OIDC_CLIENT_SECRET: secret, NODE_EXTRA_CA_CERTS: cert, ...(external ? {} : { MEITHEAL_OIDC_ONLY: "false" }),
    })
    directory = local.folder
    port = Number(new URL(local.origin).port)
    app = spawn(process.execPath, ["scripts/serve.mjs"], { cwd: web, env: local.env, stdio: ["ignore", "ignore", "inherit"] })
    await expect.poll(() => fetch(local.origin + "/api/health").then(res => res.status).catch(() => 0)).toBe(200)
    const page = await context.newPage()
    await page.goto(origin + "/sign-in?use=code")
    const setup = page.locator("form[data-session-form=redeem]")
    await setup.locator("[name=handle]").fill("alex")
    await setup.locator("[name=code]").fill(local.code)
    await setup.locator("[name=displayName]").fill("Alex")
    if (external) {
      await expect(setup.locator("[type=password]")).toHaveCount(0)
      const passwordLogin = await page.request.post(origin + "/api/auth/session", {
        headers: { origin }, data: { action: "login", handle: "alex", password: local.password, duration: "365" },
      })
      expect(passwordLogin.status()).toBe(403)
      await setup.locator("button[type=submit]").click()
      await expect(page).toHaveURL(origin + "/auth/oidc/confirm")
      expect((await page.request.get(origin + "/api/boards")).status()).toBe(401)
      await page.getByRole("button", { name: "Confirm account" }).click()
      await expect(page).toHaveURL(origin + "/boards")
      await page.goto(origin + "/settings#sign-in")
      await expect(page.locator("#sign-in input[type=password], #people input[type=password]")).toHaveCount(0)
      const form = page.locator("form[data-session-form=provider-duration]")
      const session = () => page.locator("html").getAttribute("data-browser-session")
      const original = await session()
      wrongClaim = "sub"
      await form.locator("select").selectOption("unlimited")
      await form.locator("button").click()
      await expect(page).toHaveURL(origin + "/settings?provider=failed#sign-in")
      expect(await session()).toBe(original)
      wrongClaim = ""
      await form.locator("select").selectOption("365")
      await form.locator("button").click()
      await expect(page).toHaveURL(origin + "/settings#sign-in")
      await expect(form.locator("select")).toHaveValue("365")
      expect(await session()).not.toBe(original)
      const invite = page.locator("form[data-session-form=invite]")
      await invite.locator("[name=handle]").fill("sam")
      await invite.locator("button").click()
      await expect(page.getByRole("heading", { name: "Invite @sam?" })).toBeVisible()
      await page.getByText("Provider account identifier").click()
      await expect(page.getByText("local-subject", { exact: true })).toBeVisible()
      await page.getByRole("button", { name: "Confirm change" }).click()
      await expect(page.getByRole("status")).toContainText("Share this code")
      expect(prompts).toEqual(["login", "login", "login", "login"])
      await page.goto(origin + "/settings#sign-in")
      await page.locator("[data-session-form=link-ha] button").click()
      await expect(page).toHaveURL(origin + "/auth/oidc/confirm")
      await expect(page.getByText("@alex-home", { exact: true })).toBeVisible()
      await page.getByRole("button", { name: "Confirm link" }).click()
      await expect(page).toHaveURL(origin + "/sign-in")
      await page.locator("[name=handle]").fill("@sam")
      await page.locator("button[value=ha]").click()
      await expect(page).toHaveURL(origin + "/sign-in?provider=failed")
      expect((await page.request.get(origin + "/api/boards")).status()).toBe(401)
      for (const failure of ["disconnect", "old", "signature", "cleanup", ""]) {
        await page.locator("[name=handle]").fill("@Alex")
        home.state.failure = failure
        const returned = page.waitForResponse(res => res.url().startsWith(origin + "/auth/ha/callback?"))
        await page.locator("button[value=ha]").click()
        await returned
        await expect(page).toHaveURL(origin + (failure ? "/sign-in?provider=failed" : "/boards"))
        expect((await page.request.get(origin + "/api/boards")).status()).toBe(failure ? 401 : 200)
      }
      expect(home.pending.size).toBe(0)
      expect(home.state.revoked).toBe(7)
      await page.goto(origin + "/settings#sign-in")
      await page.locator("[data-session-form=unlink-ha] button").click()
      await expect(page).toHaveURL(origin + "/auth/oidc/confirm")
      await page.getByRole("button", { name: "Confirm unlink" }).click()
      await expect(page).toHaveURL(origin + "/sign-in")
      await page.locator("button[value=ha]").click()
      await expect(page).toHaveURL(origin + "/sign-in?provider=failed")
      return
    }
    await setup.locator("[name=password]").fill(local.password)
    await setup.locator("button[type=submit]").click()
    await expect(page).toHaveURL(origin + "/boards")
    const manage = async (action: "link" | "unlink") => {
      await page.goto(origin + "/settings#sign-in")
      const form = page.locator("form[data-session-form=" + action + "]")
      await form.locator("[name=password]").fill(local.password)
      await form.locator("button").click()
    }
    await manage("link")
    await expect(page).toHaveURL(origin + "/auth/oidc/confirm")
    const remaining = Number(await page.locator("html").getAttribute("data-browser-remaining"))
    expect(remaining).toBeGreaterThan(0)
    expect(remaining).toBeLessThanOrEqual(12 * 60 * 60 * 1000)
    const previous = await page.locator("[name=confirmation]").inputValue()
    await manage("link")
    await expect(page).toHaveURL(origin + "/auth/oidc/confirm")
    expect(await page.evaluate(async confirmation => (await fetch("/api/auth/session", {
      method: "POST", headers: { "content-type": "application/json" },
      body: JSON.stringify({ action: "confirm-link", confirmation }),
    })).status, previous)).toBe(409)
    await page.getByRole("button", { name: "Confirm link" }).click()
    await expect(page).toHaveURL(origin + "/sign-in")
    const login = async (automatic?: string) => {
      await page.goto(origin + "/sign-in")
      await page.locator("[name=duration]").selectOption("365")
      if (automatic) {
        await page.locator("[name=handle]").fill(automatic)
        await page.locator("[name=automatic]").check()
      }
      const result = page.waitForResponse(res => res.url().startsWith(callback + "?"))
      await page.getByRole("button", { name: "Continue with OpenID Connect" }).click()
      await result
    }
    for (const claim of ["nonce", "iss", "aud", "sub", ""]) {
      wrongClaim = claim
      await login(claim ? undefined : "sam")
      await expect(page).toHaveURL(origin + "/sign-in?provider=failed")
      if (!claim) {
        await page.goBack()
        await expect(page.locator("input[name=automatic]")).toBeVisible()
        await expect(page.locator("input[name=automatic]")).not.toBeChecked()
      }
      expect((await page.request.get(origin + "/api/boards")).status()).toBe(401)
    }
    await page.goto(origin + "/sign-in")
    await page.locator("[name=handle]").fill("sam")
    await page.getByRole("button", { name: "Continue with OpenID Connect" }).click()
    await expect(page).toHaveURL(origin + "/sign-in?provider=failed")
    expect((await page.request.get(origin + "/api/boards")).status()).toBe(401)
    await login("alex")
    await expect(page).toHaveURL(origin + "/boards")
    const session = (await context.cookies()).find(c => c.name === "__Host-meitheal")
    expect(session?.expires).toBeGreaterThan(Date.now() / 1000 + 364 * 86400)
    await page.goto(origin + "/settings#sign-in")
    const fallback = page.locator("form[data-session-form=provider-duration]")
    await fallback.locator("summary").click()
    await fallback.locator("select").selectOption("7")
    await fallback.locator("[name=password]").fill(local.password)
    await Promise.all([page.waitForEvent("load"), fallback.getByText("Update session").click()])
    await expect(fallback.locator("select")).toHaveValue("7")
    await manage("unlink")
    await expect(page).toHaveURL(origin + "/auth/oidc/confirm")
    await page.getByRole("button", { name: "Confirm unlink" }).click()
    await expect(page).toHaveURL(origin + "/sign-in")
    await login()
    expect((await page.request.get(origin + "/api/boards")).status()).toBe(401)
    await expect(page).toHaveURL(origin + "/sign-in?provider=failed")
    expect(exchanges).toBe(11)
    expect(prompts).toEqual(["login", "login", "login", "login", "login", "login", "none", "login", "none", "login", "login"])
  } finally {
    await context.close()
    home.close()
    proxy.close()
    provider.close()
    proxy.closeAllConnections()
    provider.closeAllConnections()
    if (app && app.exitCode === null && app.signalCode === null) {
      const ended = once(app, "exit")
      app.kill()
      await ended
    }
    if (directory) await rm(directory, { recursive: true, force: true })
    await rm(root, { recursive: true, force: true })
  }
})
}
