# Use Home Assistant to sign in to standalone Meitheal

This optional integration confirms a new Home Assistant login for **one** separate Meitheal installation. The Home Assistant App already signs you in through ingress. Leave the App and its existing Meitheal integration as they are.

## Before pairing

- Use Home Assistant Core 2026.11.3 or later with native Home Assistant sign-in. Core must support S256 and replies after token revocation. Core 2026.10.4 cannot send that reply and pairing stays off.
- Give Home Assistant and standalone Meitheal separate HTTPS hostnames with trusted certificates. Keep their clocks in sync. Exclude authorization query strings, tokens and WebSocket frames from logs.
- Keep an independent way to sign in to Meitheal. Verify that it works before pairing.
- Generate a unique 32-byte random key for this pair. Store it as 64 lowercase hexadecimal characters in a private regular file readable by the Home Assistant process. Use mode `0400` or `0600`. Use an absolute path **outside the Home Assistant configuration directory** and exclude the key from backups, snapshots and shared folders. On a container host, mount the file read-only. If your installation cannot provide that storage, leave pairing off.

## Pair the two installations

1. Copy the `meitheal_sign_in` directory into `custom_components` in the Home Assistant configuration directory.
2. Add the following entry to `configuration.yaml`. Replace the example address with the exact Meitheal HTTPS origin and one trailing slash. Supply the path visible inside Home Assistant.

   ```yaml
   meitheal_sign_in:
     client_id: "https://tasks.example.org/"
     key_file: "/run/secrets/meitheal-pairing.key"
   ```

3. Check the configuration and restart Home Assistant. For standalone Meitheal set `MEITHEAL_ORIGIN=https://tasks.example.org` and `MEITHEAL_HA_AUTH_ORIGIN=https://home.example.org` using your own addresses. Inject the same key into `MEITHEAL_HA_PAIRING_KEY` through private runtime configuration. Restart Meitheal.
4. Sign in to your independent Meitheal profile and link Home Assistant in **Sign-in & security**. Complete both sign-in checks. Verify the names and addresses before confirming. Then try **Continue with Home Assistant**. Check that you see the correct profile and only its Boards.

## What this enables

Meitheal uses [Home Assistant authorization](https://contributors.home-assistant.io/core/internals/auth-api/) with a temporary credential. The [WebSocket](https://contributors.home-assistant.io/core/internals/websocket-api/) command `meitheal/sign_in` accepts only a new, active person's native login for the configured client. It rejects system users, trusted-network logins, long-lived tokens and credentials issued more than 60 seconds ago. It revokes that login and checks the removal in Core before it signs a one-use challenge with the user ID, username, display name, client ID and issue time. Your other Home Assistant sessions stay active. The proof carries no Home Assistant roles.

## If sign-in fails

Use your independent method. Check the Core version, private file permissions, matching keys, HTTPS addresses and clocks. Restart both services after changing the key. Start a fresh sign-in. Never paste the key or a callback URL into a support request.

Before replacing or restoring either system, disable pairing and revoke existing Meitheal sessions. Generate a new key even if you reuse the address. Reconnect with fresh proof of both logins. To retire the integration, unlink in Meitheal first, remove the pairing settings from both services, restart both and remove the private file.
