---
type: "Guide"
title: "Choose how long to stay signed in"
description: "Manage standalone browser sessions, connect a provider and end access on a lost device."
---

# Choose how long to stay signed in

Home Assistant controls sign-in in the App, including Companion. Open the App through Home Assistant as usual. In the App or on a local installation without sign-in, choose **Settings → People & Notifications → Sign-in & security → Pause Meitheal after**. Choose 12 hours, 1, 7, 30, 90 or 365 days, or **Unlimited** (no pause). Review the warning and select **Confirm timer**. The timer starts when you save or continue. Activity does not reset it. Your open drafts stay in place. Anyone using this browser can continue. Lock your device to protect access. A timer cannot extend a Home Assistant session.

## Standalone sign-in

Use **Stay signed in on this browser** at `/sign-in`. To change it later, select your profile or open **Settings → People & Notifications → Sign-in & security** at `/settings#sign-in`. Choose a duration and continue with your provider. Your provider handles the password, passkey or other sign-in method. It can accept a recent sign-in. If the host uses local passwords, select **Update session** after entering your current password. The new duration starts immediately. Other tabs must reload. Other devices keep their existing durations.

| Choice | When access ends |
| --- | --- |
| Browser session (default) | When the browser drops its session cookie or after 12 hours, whichever comes first. Some browsers restore tabs and session cookies. Always sign out on a shared device. |
| 1, 7, 30, 90 or 365 days | At the fixed expiry shown in Settings. Returning to Meitheal does not extend it. |
| Unlimited | No scheduled server expiry. Use only on a private device. Meitheal renews the one-year cookie on later visits. Clearing cookies, browser retention limits or long inactivity can still require a new sign-in. |

Choose **Sign out** before sharing a device. For a lost device, sign in elsewhere and choose **Sign out other browsers**. **Sign out everywhere** also ends the current session. A password change, account recovery, disabling the account or changing a linked method invalidates access. Sign-out in Meitheal leaves your provider session alone. For a lost device, lock it and revoke sessions at the identity provider and Home Assistant too. If account control is uncertain, disable the standalone profile or start host recovery. To remove someone permanently, remove access in each service, including HA App access. An already visible offline tab can still show old content until hidden or reconnected. In other tabs, the next request must pass a new check. If a browser cannot verify a hidden page, reconnect before resuming.

Unlimited access increases the time a stolen cookie could remain useful. Use a short duration where possible. See [OWASP session expiration](https://cheatsheetseries.owasp.org/cheatsheets/Session_Management_Cheat_Sheet.html#session-expiration) and [browser cookie limits](https://developer.chrome.com/blog/cookie-max-age-expires).

## Connect an OpenID Connect provider

Use a dedicated HTTPS origin for standalone Meitheal. Terminate TLS at a trusted reverse proxy, preserve the original Host and Origin, and restrict direct access to the listener. Keep private routes and callbacks out of proxy caches. Suppress query strings on callback access logs. The host controls enrolment. No public registration is available.

**Existing accounts** · Before you restart with a provider for the first time, set `MEITHEAL_OIDC_ONLY=false` to keep password sign-in while people connect accounts. Each person opens **Sign-in & security**, checks the provider host, enters their local password and selects **Link account**. Verify both names and the issuer. If names match, check the provider account identifier before confirming within five minutes. Linking signs them out everywhere. Test provider sign-in for each person before switching to provider-only mode. An unlinked person can also use [host recovery](local-accounts.md).

1. In [Pocket ID](https://pocket-id.org/docs/setup/connect-an-app), create a confidential client. For a service at `https://tasks.example.org`, register exactly `https://tasks.example.org/auth/oidc/callback`. Use the authorization code flow and S256. Permit the household members who need access.
2. On the host, set `MEITHEAL_OIDC_ISSUER` to the exact HTTPS issuer, including any trailing slash. Supply `MEITHEAL_OIDC_CLIENT_ID` and `MEITHEAL_OIDC_CLIENT_SECRET` from private runtime configuration. Set `MEITHEAL_OIDC_NAME` to a recognizable name such as `Pocket ID`. Use `MEITHEAL_OIDC_AUTH=basic` for client secret basic authentication. The default uses client secret post. For a new installation set `MEITHEAL_OIDC_ONLY=true`. This is the default with a configured issuer. Restart the standalone service.
3. For a new account use a [host setup or invitation code](local-accounts.md) at `/sign-in?use=code`. Enter the handle, code and display name. Choose a duration and continue to the provider. Check the names and issuer before confirming. You do not need a Meitheal password.
4. Choose a session duration, then **Continue with Pocket ID**. To use an already authenticated provider session, enter your handle and select **Use an active provider session for my handle**. Meitheal tries once. With the box clear, Meitheal requests a fresh sign-in and checks the signed authentication time. The issuer controls whether it asks for another gesture. If you enter a handle, it must match in either case. A mismatch or cancellation returns to sign-in. A matching name, email or forwarded identity header never grants access.
5. In provider-only mode manage your credentials with the provider. In mixed mode, people who have a local password can **Unlink account** after verifying both methods. A provider-only enrolment creates no local password. To add one, the host must enable mixed mode and start recovery.

**[Review all accounts offline first](local-accounts.md#review-retained-passwords-offline).** Enabling mixed mode reactivates every retained password in the household, even if the change is for one person. Verify credentials and disable or lock accounts that should no longer have access before switching. To return to provider-only mode, verify every remaining person has a working provider link, set `MEITHEAL_OIDC_ONLY=true` and restart. Changing between modes suspends paired HA logins. Sign in independently and verify both methods again before using HA. Changing modes ends browser sessions and cancels all one-time codes, including setup and host recovery. Provider-only registration changes also invalidate outstanding codes. Issue fresh codes after the change. Removing all provider settings after provider-only use blocks browser access. Restore the settings or explicitly set `MEITHEAL_OIDC_ONLY=false` for local recovery.

The provider must publish S256, use HTTPS discovery and endpoints on the issuer origin, and return a signed ID token with a nonce. Enrolment, linking, provider-confirmed session changes and provider administration require a fresh signed authentication time. The provider chooses when to request a new gesture. A provider change, removal or client secret rotation suspends existing links. Reprove both methods to resume. Normal provider signing key changes do not require new links.

### Provider checks

Pocket ID 3.0.0 passed a local HTTPS browser check with passkey authentication, linking, a 365-day sign-in, unlinking and refusal after unlinking. Both client secret methods passed. [Tinyauth](https://tinyauth.app/docs/guides/oidc/) 5.2.0 did not advertise S256 in the tested configuration. Meitheal refused that provider before redirecting. Check the issuer metadata before enabling a new version. A Google account can be used through a compatible broker that verifies the person and issues the required proof. Direct Google sign-in has not been qualified. Do not configure proxy headers as a substitute for proof of identity.

## Link Home Assistant to a standalone profile

If you use the Home Assistant App, keep opening Meitheal through Home Assistant. It signs you in automatically. The following option is for a **separate standalone household** with its own HTTPS address. It lets you sign in to your existing standalone profile with a paired Home Assistant login. It does not merge databases or transfer Home Assistant permissions.

Only use a trusted standalone host. It temporarily handles Home Assistant access and refresh tokens. Cancelling a link stops the association but cannot undo the exchange.

1. Ask the host to enable [Meitheal Sign-in](../../integrations/home-assistant/custom_components/meitheal_sign_in/README.md) on the intended Home Assistant Core installation. Use a recent Core version with S256 and deferred WebSocket closure. The pairing requires a private key file outside the HA configuration and backups, and two distinct HTTPS hostnames. Keep the normal task integration separate.
2. On the standalone host set `MEITHEAL_HA_AUTH_ORIGIN` to the exact origin, such as `https://home.example.org`, without a trailing slash. Supply the same 64 lowercase hexadecimal characters as `MEITHEAL_HA_PAIRING_KEY` through private runtime configuration. Restart Meitheal. The only HA callback is `https://tasks.example.org/auth/ha/callback` for a service at `https://tasks.example.org`.
3. Sign in independently. In **Settings → Sign-in & security**, check the HA hostname and select **Link Home Assistant**. Verify your independent method using the configured provider or your local password. Sign in on the Home Assistant page using its native account. Trusted-network access cannot prove a link. Check both names, the HA username and the host, then select **Confirm link** within five minutes of starting. Cancel if the names are wrong.
4. Linking signs you out on all devices. Choose the duration and **Continue with Home Assistant** to return. Leave the handle blank or enter the linked handle. A mismatch returns to sign-in without opening a session. Your standalone grants apply. To remove the link, verify both methods again with **Unlink Home Assistant** and **Confirm unlink**. Sign in independently afterward.

Home Assistant verifies each new login. Meitheal retains no HA login token. A standalone session has its own expiry. To withdraw access immediately, sign out everywhere or disable the account in Meitheal as well. If the HA installation is replaced or restored, use a **new pairing key on both hosts before enabling access**. Removing or changing the pairing configuration suspends old links during standalone startup. Always run host commands with the same provider and pairing settings as the service. Restoring the previous key does not reactivate suspended links. Prove both methods again. If a method is lost, follow [host recovery](local-accounts.md). A retired HA login uses an issuer such as `ha+https://home.example.org`. Keep the old login reserved.
