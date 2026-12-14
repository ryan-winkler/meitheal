"""Confirm a new Home Assistant login for one paired Meitheal installation."""

import hmac
import logging
import os
from pathlib import Path
import re
import stat
from typing import Any

import probatio
from yarl import URL

from homeassistant.auth.models import TOKEN_TYPE_NORMAL
from homeassistant.components import websocket_api
from homeassistant.core import HomeAssistant, callback
from homeassistant.helpers.typing import ConfigType
from homeassistant.util import dt as dt_util

DOMAIN = "meitheal_sign_in"
_LOGGER = logging.getLogger(__name__)


def _client_id(value: str) -> str:
    """Accept only the canonical HTTPS origin with one trailing slash."""
    try:
        url = URL(value)
        if url.scheme == "https" and str(url.origin()) + "/" == value:
            return value
    except ValueError:
        pass
    raise probatio.Invalid("Use an HTTPS origin such as https://tasks.example.org/")


CONFIG_SCHEMA = probatio.Schema(
    {
        probatio.Required(DOMAIN): {
            probatio.Required("client_id"): probatio.All(str, _client_id),
            probatio.Required("key_file"): str,
        }
    },
    extra=probatio.ALLOW_EXTRA,
)


def _read_key(path: Path, config: Path) -> bytes:
    """Keep the per-installation key separate from restored HA configuration."""
    if not path.is_absolute() or path.resolve(strict=True).is_relative_to(
        config.resolve()
    ):
        raise ValueError
    fd = os.open(path, os.O_RDONLY | os.O_NOFOLLOW | os.O_NONBLOCK)
    with os.fdopen(fd, "rb") as file:
        info = os.fstat(fd)
        if not stat.S_ISREG(info.st_mode) or stat.S_IMODE(info.st_mode) not in (
            0o400,
            0o600,
        ):
            raise ValueError
        data = file.read(129)
    if len(data) > 128 or not re.fullmatch(rb"[0-9a-f]{64}", data.strip()):
        raise ValueError
    return bytes.fromhex(data.strip().decode("ascii"))


async def async_setup(hass: HomeAssistant, config: ConfigType) -> bool:
    """Enable only if Core can send a result after revoking this connection."""
    if not hasattr(websocket_api.ActiveConnection, "async_defer_auth_close"):
        _LOGGER.error("Update Home Assistant Core to enable Meitheal Sign-in")
        return False

    settings = config[DOMAIN]
    client_id = settings["client_id"]
    try:
        key = await hass.async_add_executor_job(
            _read_key, Path(settings["key_file"]), Path(hass.config.config_dir)
        )
    except OSError, ValueError:
        _LOGGER.error("Check the Meitheal Sign-in key file, location and permissions")
        return False

    @websocket_api.websocket_command(
        {
            probatio.Required("type"): "meitheal/sign_in",
            probatio.Required("challenge"): probatio.Match(r"^[0-9a-f]{64}\Z"),
        }
    )
    @websocket_api.ws_require_user(allow_system_user=False)
    @callback
    def sign_in(
        hass: HomeAssistant,
        connection: websocket_api.ActiveConnection,
        msg: dict[str, Any],
    ) -> None:
        """Consume this short-lived login before releasing a signed identity."""
        user = connection.user
        token = user.refresh_tokens.get(connection.refresh_token_id)
        if (
            not token
            or token.user is not user
            or token.token_type != TOKEN_TYPE_NORMAL
            or token.client_id != client_id
            or not token.credential
            or token.credential.auth_provider_type != "homeassistant"
            or token.credential not in user.credentials
            or not 0 <= (dt_util.utcnow() - token.created_at).total_seconds() <= 60
            or not user.name
        ):
            connection.send_error(msg["id"], "invalid_login", "Sign in again.")
            return

        username = token.credential.data.get("username")
        if not isinstance(username, str) or not username or any(
            char in username for char in "\r\n"
        ):
            connection.send_error(msg["id"], "invalid_login", "Check your username.")
            return

        with connection.async_defer_auth_close():
            hass.auth.async_remove_refresh_token(token)
            if hass.auth.async_get_refresh_token(token.id) is not None:
                connection.send_error(msg["id"], "revocation_failed", "Sign in again.")
                return

            created_at = int(token.created_at.timestamp())
            proof = "\n".join(
                (
                    "meitheal-sign-in-v1",
                    msg["challenge"],
                    client_id,
                    user.id,
                    str(created_at),
                    username,
                    user.name,
                )
            )
            connection.send_result(
                msg["id"],
                {
                    "user_id": user.id,
                    "username": username,
                    "name": user.name,
                    "client_id": client_id,
                    "created_at": created_at,
                    "signature": hmac.digest(key, proof.encode(), "sha256").hex(),
                },
            )

    websocket_api.async_register_command(hass, sign_in)
    return True
