"""Helpers and preflight checks for the Camofox anti-detection Firefox MCP provider."""

from __future__ import annotations

import os
import urllib.request
from collections.abc import Callable
from dataclasses import dataclass
from pathlib import Path
from typing import Any

from ..system import node as node_runtime


@dataclass(frozen=True)
class CamofoxCheck:
    ok: bool
    mode: str  # "daemon" | "direct" | "missing"
    message: str


def camofox_mcp_script() -> Path:
    """Bundled Node ESM MCP server driving Camofox (daemon or direct Camoufox)."""
    return Path(__file__).resolve().parent / "camofox_mcp" / "server.mjs"


def camofox_url(get: Callable[[str, Any], Any]) -> str:
    """Configured Camofox HTTP server URL (env overrides config); empty string when unset."""
    env = (os.environ.get("RAE_CAMOFOX_URL") or os.environ.get("CAMOFOX_URL") or "").strip()
    if env:
        return env.rstrip("/")
    configured = str(get("camofox_url", "") or "").strip()
    return configured.rstrip("/")


def camofox_dir(get: Callable[[str, Any], Any]) -> Path | None:
    """Directory holding camofox-browser's package.json and node_modules (camoufox-js + playwright-core)."""
    candidates: list[Path] = []
    if env := (os.environ.get("RAE_CAMOFOX_DIR") or "").strip():
        candidates.append(Path(env).expanduser())
    if configured := str(get("camofox_dir", "") or "").strip():
        candidates.append(Path(configured).expanduser())
    candidates.append(Path.home() / "camofox-browser")
    for directory in candidates:
        if (directory / "node_modules" / "camoufox-js").is_dir() and (directory / "node_modules" / "playwright-core").is_dir():
            return directory
    return None


def camofox_api_key() -> str:
    return (os.environ.get("RAE_CAMOFOX_API_KEY") or os.environ.get("CAMOFOX_API_KEY") or "").strip()


def camofox_mcp_argv(
    *,
    run_id: str,
    save_har_path: Path,
    headless: bool,
    get: Callable[[str, Any], Any],
) -> list[str]:
    """Direct argv to spawn the bundled Camofox MCP server without npx."""
    node_bin = node_runtime.trusted_which("node") or "node"
    argv = [
        node_bin,
        str(camofox_mcp_script()),
        "--run-id",
        run_id,
        "--save-har-path",
        str(save_har_path),
    ]
    if headless:
        argv.append("--headless")
    if url := camofox_url(get):
        argv += ["--camofox-url", url]
    if key := camofox_api_key():
        argv += ["--camofox-api-key", key]
    if directory := camofox_dir(get):
        argv += ["--camofox-dir", str(directory)]
    return argv


def _probe_daemon_health(url: str, timeout: float = 1.5) -> bool:
    try:
        req = urllib.request.Request(f"{url}/health", method="GET")
        with urllib.request.urlopen(req, timeout=timeout) as resp:
            return 200 <= resp.status < 300
    except Exception:
        return False


def check_camofox_runtime(get: Callable[[str, Any], Any]) -> CamofoxCheck:
    """Read-only runtime check for dry-run and startup diagnostics."""
    script = camofox_mcp_script()
    if not script.is_file():
        return CamofoxCheck(False, "missing", f"bundled Camofox MCP script not found at {script}")
    if node_runtime.trusted_which("node") is None:
        return CamofoxCheck(False, "missing", "node not found in PATH; required to run the Camofox MCP server")

    url = camofox_url(get)
    if url and _probe_daemon_health(url):
        return CamofoxCheck(True, "daemon", f"live Camofox daemon reachable at {url}")

    directory = camofox_dir(get)
    if directory is not None:
        note = f"direct Camoufox via {directory}"
        if url:
            note += f" (daemon at {url} not running; falling back to direct launch)"
        return CamofoxCheck(True, "direct", note)

    return CamofoxCheck(
        False,
        "missing",
        "no live Camofox server reachable and camoufox-js/playwright-core not found; "
        "set camofox_url (RAE_CAMOFOX_URL) or camofox_dir (RAE_CAMOFOX_DIR) to your camofox-browser checkout",
    )
