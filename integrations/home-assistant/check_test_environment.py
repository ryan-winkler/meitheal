"""Verify the frozen Core test environment, including intentional substitutions."""

import subprocess
from importlib.metadata import PackageNotFoundError, version
from pathlib import Path

import meteorjson
import orjson


def main():
    try:
        version("orjson")
    except PackageNotFoundError:
        pass
    else:
        raise SystemExit("Remove orjson and reinstall the test lock in a fresh venv.")
    if orjson is not meteorjson:
        raise SystemExit("The orjson compatibility import must resolve to meteorjson.")

    core = version("homeassistant")
    expected = []
    # Core and these two libraries still declare the original distribution.
    # Check every line so another incompatible dependency cannot pass unnoticed.
    if core in {"2026.10.4", "2026.11.3"}:
        pin = "3.11.9" if core == "2026.10.4" else "3.13.0"
        requirements = {
            "homeassistant": f"=={pin}",
            "aiohasupervisor": ">=3.6.1,<4.0.0",
            "webrtc-models": ">=3.10.7",
        }
        expected = [
            f"The package `{name}` requires `orjson{spec}`, but it's not installed"
            for name, spec in requirements.items()
        ]
    if core == "2026.10.4":
        override = Path(__file__).with_name("overrides-2026.10.txt").read_text()
        pillow = next(
            line.split("==")[1]
            for line in override.splitlines()
            if line.startswith("pillow==")
        )
        expected.append(
            f"The package `homeassistant` requires `pillow==12.3.0`, but `{pillow}` is installed"
        )
    if expected:
        expected.append(f"Found {len(expected)} incompatibilities")

    result = subprocess.run(
        ["uv", "pip", "check", "-q"],
        stdout=subprocess.PIPE,
        stderr=subprocess.STDOUT,
        text=True,
        check=False,
    )
    if result.returncode != int(bool(expected)) or sorted(
        result.stdout.splitlines()
    ) != sorted(expected):
        raise SystemExit(f"Unexpected Core {core} dependency report:\n{result.stdout}")


if __name__ == "__main__":
    main()
