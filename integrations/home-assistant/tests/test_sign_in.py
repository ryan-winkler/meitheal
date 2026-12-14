"""Paired Home Assistant sign-in uses a separate, one-use human login."""

from datetime import timedelta
import hmac
from unittest.mock import patch

import probatio
import pytest
from homeassistant.auth.models import TOKEN_TYPE_LONG_LIVED_ACCESS_TOKEN
from homeassistant.components import websocket_api
from homeassistant.setup import async_setup_component

from custom_components.meitheal_sign_in import (
    CONFIG_SCHEMA,
    DOMAIN,
    _read_key,
    async_setup,
)

CLIENT = "https://tasks.example.org/"
KEY = bytes(range(32))
CHALLENGE = "a7" * 32
REQUEST = {"id": 1, "type": "meitheal/sign_in", "challenge": CHALLENGE}


@pytest.fixture
def config(tmp_path):
    """Use a private key outside the test Home Assistant configuration."""
    key = tmp_path / "pairing.key"
    key.write_text(KEY.hex() + "\n")
    key.chmod(0o600)
    return CONFIG_SCHEMA({DOMAIN: {"key_file": str(key), "client_id": CLIENT}})


@pytest.mark.parametrize(
    "client",
    [
        "http://tasks.example.org/",
        CLIENT + "app",
        CLIENT + "?v",
        "https://a@b/",
        "https:///",
    ],
)
def test_only_canonical_clients(config, client):
    config[DOMAIN]["client_id"] = client
    with pytest.raises(probatio.Invalid):
        CONFIG_SCHEMA(config)


def test_private_file(tmp_path):
    key = tmp_path / "key"
    config = tmp_path / "config"
    key.write_text(KEY.hex())
    key.chmod(0o644)
    with pytest.raises(ValueError):
        _read_key(key, config)
    key.chmod(0o400)
    with pytest.raises(ValueError):
        _read_key(key, tmp_path)
    assert _read_key(key, config) == KEY
    key.chmod(0o600)
    key.write_text(KEY.hex().upper())
    with pytest.raises(ValueError):
        _read_key(key, config)


async def test_feature_check(hass, config):
    """Older Core lacks the secure reply after revocation."""
    with patch.object(websocket_api, "ActiveConnection", object):
        assert not await async_setup(hass, config)
    assert "meitheal/sign_in" not in hass.data.get("websocket_api", {})


async def test_key_unavailable(hass, config, tmp_path):
    """Missing configuration must not leave the command registered."""
    config[DOMAIN]["key_file"] = str(tmp_path / "missing.key")
    assert not await async_setup(hass, config)
    assert "meitheal/sign_in" not in hass.data.get("websocket_api", {})


@pytest.fixture
async def paired(hass, hass_admin_user, hass_admin_credential, hass_ws_client, config):
    if not hasattr(websocket_api.ActiveConnection, "async_defer_auth_close"):
        assert not await async_setup(hass, config)
        pytest.skip("Core does not support a secure response after token removal")
    assert await async_setup_component(hass, DOMAIN, config)
    token = await hass.auth.async_create_refresh_token(
        hass_admin_user, CLIENT, credential=hass_admin_credential
    )
    access = hass.auth.async_create_access_token(token)
    socket = await hass_ws_client(hass, access)
    yield socket, token, access
    await socket.close()
    await socket.client.close()


async def test_websocket_result_after_revocation(hass, paired, hass_access_token):
    """The actual socket returns one proof. A separate login remains active."""
    socket, token, access = paired
    await socket.send_json(REQUEST)
    message = await socket.receive_json(timeout=3)
    assert message["success"]
    assert hass.auth.async_get_refresh_token(token.id) is None
    assert hass.auth.async_validate_access_token(access) is None
    assert hass.auth.async_validate_access_token(hass_access_token) is not None
    created = int(token.created_at.timestamp())
    data = f"meitheal-sign-in-v1\n{CHALLENGE}\n{CLIENT}\n{token.user.id}\n{created}\nadmin\n{token.user.name}"
    assert message["result"] == {
        "user_id": token.user.id,
        "username": "admin",
        "name": token.user.name,
        "client_id": CLIENT,
        "created_at": created,
        "signature": hmac.digest(KEY, data.encode(), "sha256").hex(),
    }
    # Close from the client after receiving the proof, like the standalone app.
    assert not socket.closed
    await socket.close()


@pytest.mark.parametrize(
    "case",
    [
        "wrong_client",
        "long_lived",
        "stale",
        "trusted",
        "missing_credential",
        "system",
        "disabled",
        "challenge",
        "cleanup",
    ],
)
async def test_no_proof_for_invalid_login(hass, paired, case):
    socket, token, _ = paired
    message = REQUEST.copy()
    if case == "wrong_client":
        token.client_id = CLIENT + "unpaired"
    elif case == "long_lived":
        token.token_type = TOKEN_TYPE_LONG_LIVED_ACCESS_TOKEN
    elif case == "stale":
        token.created_at -= timedelta(seconds=61)
    elif case == "trusted":
        token.credential.auth_provider_type = "trusted_networks"
    elif case == "missing_credential":
        token.credential = None
    elif case == "system":
        token.user.system_generated = True
    elif case == "disabled":
        token.user.is_active = False
    elif case == "challenge":
        message["challenge"] += "\n"

    with patch.object(hass.auth, "async_remove_refresh_token") as remove:
        await socket.send_json(message)
        response = await socket.receive_json(timeout=3)
        assert not response["success"]
        assert "result" not in response
        if case == "cleanup":
            remove.assert_called_once_with(token)
            assert response["error"]["code"] == "revocation_failed"
        else:
            remove.assert_not_called()
