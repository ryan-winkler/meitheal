---
type: "Guide"
title: "Choose how long to stay signed in"
description: "Manage standalone browser sessions, connect a provider and end access on a lost device."
---

# Choose how long to stay signed in

Home Assistant controls sign-in in the App, including Companion. Open the App through Home Assistant as usual. These settings apply to the [standalone service](local-accounts.md). A calendar connection does not identify a person.

Use **Stay signed in on this browser** at `/sign-in`. To change it later, select your profile or open **Settings → People & Notifications → Sign-in & security** at `/settings#sign-in`. Choose a duration, enter your Meitheal password and select **Update session**. The new duration starts immediately. Other tabs must reload. Other devices keep their existing durations.

| Choice | When access ends |
| --- | --- |
| Browser session (default) | When the browser drops its session cookie or after 12 hours, whichever comes first. Some browsers restore tabs and session cookies. Always sign out on a shared device. |
| 1, 7, 30, 90 or 365 days | At the fixed expiry shown in Settings. Returning to Meitheal does not extend it. |
| Unlimited | No scheduled server expiry. Use only on a private device. Meitheal renews the one-year cookie on later visits. Clearing cookies, browser retention limits or long inactivity can still require a new sign-in. |

Choose **Sign out** before sharing a device. For a lost device, sign in elsewhere and choose **Sign out other browsers**. **Sign out everywhere** also ends the current session. A password change, account recovery, disabling the account or changing a linked method invalidates access. Sign-out in Meitheal leaves your provider session alone. In other tabs, the next request must pass a new check. If a browser cannot verify a hidden page, reconnect before resuming.

Unlimited access increases the time a stolen cookie could remain useful. Use a short duration where possible. See [OWASP session expiration](https://cheatsheetseries.owasp.org/cheatsheets/Session_Management_Cheat_Sheet.html#session-expiration) and [browser cookie limits](https://developer.chrome.com/blog/cookie-max-age-expires).

## Connect an OpenID Connect provider

Use a dedicated HTTPS origin for standalone Meitheal. Terminate TLS at a trusted reverse proxy, preserve the original Host and Origin, and restrict direct access to the listener. Keep private routes and callbacks out of proxy caches. Suppress query strings on callback access logs. Start with a working local password. No public registration is available.

1. In [Pocket ID](https://pocket-id.org/docs/setup/connect-an-app), create a confidential client. For a service at `https://tasks.example.org`, register exactly `https://tasks.example.org/auth/oidc/callback`. Use the authorization code flow and S256. Permit the household members who need access.
2. On the host, set `MEITHEAL_OIDC_ISSUER` to the exact HTTPS issuer, including any trailing slash. Supply `MEITHEAL_OIDC_CLIENT_ID` and `MEITHEAL_OIDC_CLIENT_SECRET` from private runtime configuration. Set `MEITHEAL_OIDC_NAME` to a recognizable name such as `Pocket ID`. Use `MEITHEAL_OIDC_AUTH=basic` for client secret basic authentication. The default uses client secret post. Restart the standalone service.
3. Open **Sign-in & security**. Check the provider host, enter your local password and select **Link account**. Authenticate again at the provider. Verify both names and confirm within five minutes. This signs you out on all devices.
4. Choose a session duration, then **Continue with Pocket ID**. To use an already authenticated provider session, enter your handle and select **Use an active provider session for my handle**. Meitheal tries once. A mismatch or cancellation returns to sign-in. A matching name, email or forwarded identity header never grants access.
5. To disconnect, use **Unlink account**. Verify the password and provider again and confirm. Use [host recovery](local-accounts.md) if the provider is gone.

The provider must publish S256, use HTTPS discovery and endpoints on the issuer origin, and return a signed ID token with a nonce. Linking needs a fresh authentication time. A provider change, removal or client secret rotation suspends existing links. Reprove both methods to resume. Normal provider signing key changes do not require new links.

### Provider checks

Pocket ID 3.0.0 passed a local HTTPS browser check with passkey authentication, linking, a 365-day sign-in, unlinking and refusal after unlinking. Both client secret methods passed. [Tinyauth](https://tinyauth.app/docs/guides/oidc/) 5.2.0 did not advertise S256 in the tested configuration. Meitheal refused that provider before redirecting. Keep password sign-in available and check the issuer metadata before trying another version. Do not configure proxy headers as a substitute for proof of identity.
