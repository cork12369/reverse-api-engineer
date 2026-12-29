"""Tests for the Camofox anti-detection Firefox MCP agent provider."""

from __future__ import annotations

import http.server
import json
import os
import shutil
import socket
import subprocess
import threading
import time
from pathlib import Path
from unittest.mock import patch

import pytest
from click.testing import CliRunner

from reverse_api import inputs
from reverse_api.browser.camofox import camofox_dir, camofox_mcp_argv, camofox_mcp_script, check_camofox_runtime
from reverse_api.checks.report import BROWSER_SERVERS, BrowserLog
from reverse_api.cli.commands import main
from reverse_api.engines.agent import PROVIDERS, BrowserServer
from reverse_api.engines.claude.agent import ClaudeAutoEngineer
from reverse_api.repl import settings as repl_settings


def test_camofox_registered_across_choices_and_settings():
    assert "camofox" in PROVIDERS
    assert "camofox" in inputs.CHOICES["agent_provider"]
    assert "camofox" in BROWSER_SERVERS
    assert inputs.setting_problem("agent_provider", "camofox") is None
    assert inputs.setting_problem("camofox_url", "http://127.0.0.1:9377") is None
    assert inputs.setting_problem("camofox_url", "not-a-url") is not None
    assert any(value == "camofox" for value, _ in repl_settings.PROVIDERS)
    assert "camofox_url" in repl_settings.LABELS
    assert "camofox" in repl_settings.NOTES
    assert repl_settings.shown({}, "camofox_url") == "direct launch"
    assert repl_settings.shown({"camofox_url": "http://127.0.0.1:9377"}, "camofox_url") == "http://127.0.0.1:9377"


def test_browser_log_tracks_camofox_mcp_tools():
    log = BrowserLog()
    log.record("mcp__camofox__browser_navigate", False, "URL: https://example.com")
    log.record("mcp__camofox__browser_snapshot", False, "snapshot")
    assert log.worked == 2
    assert log.page_opened is True
    assert log.page_read is True
    assert log.summary()["status"] == "ok"


def test_browser_server_direct_argv_and_shield():
    captured = []

    def fake_shield(cmd: list[str]) -> list[str]:
        captured.append(cmd)
        return ["python", "-m", "reverse_api.privacy.shield", "--", *cmd]

    server = BrowserServer("camofox", "", [], shield=fake_shield, argv=["node", "/tmp/server.mjs", "--headless"])
    cmd = server.command(here=True)
    assert cmd[:4] == ["python", "-m", "reverse_api.privacy.shield", "--"]
    assert cmd[-3:] == ["node", "/tmp/server.mjs", "--headless"]
    assert captured == [["node", "/tmp/server.mjs", "--headless"]]
    assert server.command(here=False) == ["node", "/tmp/server.mjs", "--headless"]


def test_claude_auto_engineer_camofox_server_and_prompt(tmp_path):
    eng = ClaudeAutoEngineer(
        run_id="run_cf_1",
        prompt="Capture the items endpoint",
        output_dir=str(tmp_path),
        agent_provider="camofox",
        headless=True,
        start_url="https://example.com",
    )
    server = eng._browser_server()
    assert server is not None
    assert server.name == "camofox"
    assert server.argv is not None
    assert str(camofox_mcp_script()) in server.argv
    assert "--headless" in server.argv
    assert "--run-id" in server.argv
    assert "run_cf_1" in server.argv

    system_prompt, user_prompt = eng._build_auto_prompts()
    assert "Camofox MCP" in system_prompt
    assert "browser_navigate" in user_prompt
    assert "browser_network_requests" in user_prompt
    assert "browser_close" in user_prompt
    assert str(eng._shown_har) in user_prompt


def test_dry_run_with_camofox_provider_flag(tmp_path, monkeypatch):
    monkeypatch.setenv("ANTHROPIC_API_KEY", "test-key")
    with patch("reverse_api.browser.camofox.check_camofox_runtime") as mock_check:
        from reverse_api.browser.camofox import CamofoxCheck

        mock_check.return_value = CamofoxCheck(True, "direct", "direct Camoufox via /fake/camofox-browser")
        result = CliRunner().invoke(
            main,
            [
                "agent",
                "--dry-run",
                "--provider",
                "camofox",
                "--headless",
                "-u",
                "https://example.com",
                "-p",
                "Capture items API",
                "-o",
                str(tmp_path),
            ],
        )
    assert result.exit_code == 0, result.output
    payload = json.loads(result.stdout)
    assert payload["status"] == "ok"
    assert payload["would_run"]["agent_provider"] == "camofox"
    checks = {c["name"]: c for c in payload["checks"]}
    assert checks["agent_provider"]["status"] == "ok"
    assert checks["camofox:runtime"]["status"] == "ok"


def _start_fixture_http_server():
    html = (
        "<!doctype html><html><head><title>Camofox Fixture</title></head><body>"
        "<h1>Fixture Store</h1>"
        "<button id='load'>Load Items</button>"
        "<pre id='out'>idle</pre>"
        "<script>"
        "async function loadItems() {"
        "  const r = await fetch('/api/items?page=1', { headers: { 'X-Client-Test': 'camofox' } });"
        "  const j = await r.json();"
        "  document.getElementById('out').textContent = JSON.stringify(j);"
        "}"
        "document.getElementById('load').addEventListener('click', loadItems);"
        "loadItems();"
        "</script></body></html>"
    ).encode("utf-8")
    api_body = json.dumps({"items": [{"id": 1, "name": "Gothic Boots"}, {"id": 2, "name": "Silver Choker"}]}).encode("utf-8")

    class Handler(http.server.BaseHTTPRequestHandler):
        def do_GET(self):
            if self.path.startswith("/api/items"):
                self.send_response(200)
                self.send_header("Content-Type", "application/json")
                self.send_header("Content-Length", str(len(api_body)))
                self.end_headers()
                self.wfile.write(api_body)
            else:
                self.send_response(200)
                self.send_header("Content-Type", "text/html; charset=utf-8")
                self.send_header("Content-Length", str(len(html)))
                self.end_headers()
                self.wfile.write(html)

        def log_message(self, format, *args):
            pass

    srv = http.server.ThreadingHTTPServer(("127.0.0.1", 0), Handler)
    port = srv.server_address[1]
    thread = threading.Thread(target=srv.serve_forever, daemon=True)
    thread.start()
    return srv, f"http://127.0.0.1:{port}"


def _mcp_rpc(proc: subprocess.Popen[str], req_id: int, method: str, params: dict | None = None) -> dict:
    payload = {"jsonrpc": "2.0", "id": req_id, "method": method}
    if params is not None:
        payload["params"] = params
    assert proc.stdin is not None and proc.stdout is not None
    proc.stdin.write(json.dumps(payload) + "\n")
    proc.stdin.flush()
    line = proc.stdout.readline()
    assert line, f"MCP server exited before responding to {method}"
    return json.loads(line)


def _run_mcp_capture_flow(argv: list[str], target_url: str, expected_har: Path) -> None:
    proc = subprocess.Popen(
        argv,
        stdin=subprocess.PIPE,
        stdout=subprocess.PIPE,
        stderr=subprocess.PIPE,
        text=True,
        bufsize=1,
    )
    try:
        init = _mcp_rpc(proc, 1, "initialize", {"protocolVersion": "2024-11-05", "capabilities": {}, "clientInfo": {"name": "test", "version": "1"}})
        assert init["result"]["serverInfo"]["name"] == "rae-camofox-mcp"

        listed = _mcp_rpc(proc, 2, "tools/list", {})
        names = {t["name"] for t in listed["result"]["tools"]}
        assert {"browser_navigate", "browser_snapshot", "browser_network_requests", "browser_evaluate", "browser_close"} <= names

        nav = _mcp_rpc(proc, 3, "tools/call", {"name": "browser_navigate", "arguments": {"url": target_url}})
        assert not nav["result"].get("isError"), nav
        nav_text = nav["result"]["content"][0]["text"]
        assert "Load Items" in nav_text

        net = _mcp_rpc(proc, 4, "tools/call", {"name": "browser_network_requests", "arguments": {"filter": "/api/items"}})
        assert not net["result"].get("isError"), net
        assert "/api/items?page=1" in net["result"]["content"][0]["text"]

        ev = _mcp_rpc(proc, 5, "tools/call", {"name": "browser_evaluate", "arguments": {"expression": "document.title"}})
        assert not ev["result"].get("isError"), ev
        assert "Camofox Fixture" in ev["result"]["content"][0]["text"]

        closed = _mcp_rpc(proc, 6, "tools/call", {"name": "browser_close", "arguments": {}})
        assert not closed["result"].get("isError"), closed
        assert "HAR saved" in closed["result"]["content"][0]["text"]
    finally:
        if proc.stdin:
            proc.stdin.close()
        proc.wait(timeout=15)

    assert expected_har.is_file(), f"HAR not written to {expected_har}"
    har = json.loads(expected_har.read_text(encoding="utf-8"))
    entries = har["log"]["entries"]
    api_entries = [e for e in entries if "/api/items" in e["request"]["url"]]
    assert api_entries, f"Expected /api/items in HAR entries, got {[e['request']['url'] for e in entries]}"
    body_text = api_entries[0]["response"]["content"].get("text", "")
    assert "Gothic Boots" in body_text


@pytest.mark.skipif(
    shutil.which("node") is None or camofox_dir(lambda _k, d=None: d) is None,
    reason="requires node and local camofox-browser checkout",
)
def test_live_camofox_mcp_direct_mode_captures_har(tmp_path):
    srv, base_url = _start_fixture_http_server()
    try:
        run_id = "live_direct_1"
        argv = camofox_mcp_argv(
            run_id=run_id,
            save_har_path=tmp_path,
            headless=True,
            get=lambda _k, d=None: d,
        )
        _run_mcp_capture_flow(argv, base_url, tmp_path / run_id / "recording.har")
    finally:
        srv.shutdown()


@pytest.mark.skipif(
    shutil.which("node") is None or camofox_dir(lambda _k, d=None: d) is None,
    reason="requires node and local camofox-browser checkout",
)
def test_live_camofox_mcp_through_privacy_shield(tmp_path):
    """Verify reverse_api.privacy.shield wraps camofox-mcp and copies/masks HAR on browser_close."""
    from reverse_api.privacy.run import RunPrivacy

    srv, base_url = _start_fixture_http_server()
    har_root = tmp_path / "har"
    scripts_dir = tmp_path / "scripts"
    work_dir = tmp_path / "work"
    scripts_dir.mkdir()
    work_dir.mkdir()
    run_id = "live_shield_1"
    raw_dir = har_root / run_id
    privacy = RunPrivacy(scripts_dir, work_dir, raw_dir / "recording.har")
    try:
        raw_argv = camofox_mcp_argv(
            run_id=run_id,
            save_har_path=har_root,
            headless=True,
            get=lambda _k, d=None: d,
        )
        shielded_argv = privacy.shield(raw_argv, recording=raw_dir)
        _run_mcp_capture_flow(shielded_argv, base_url, raw_dir / "recording.har")
        assert privacy.shown_har.is_file(), "shield did not produce masked HAR on browser_close"
        masked = json.loads(privacy.shown_har.read_text(encoding="utf-8"))
        assert any("/api/items" in e["request"]["url"] for e in masked["log"]["entries"])
    finally:
        privacy.close()
        srv.shutdown()


@pytest.mark.skipif(
    shutil.which("node") is None or camofox_dir(lambda _k, d=None: d) is None,
    reason="requires node and local camofox-browser checkout",
)
def test_live_camofox_mcp_daemon_mode_captures_har(tmp_path):
    cf_dir = camofox_dir(lambda _k, d=None: d)
    assert cf_dir is not None

    with socket.socket(socket.AF_INET, socket.SOCK_STREAM) as s:
        s.bind(("127.0.0.1", 0))
        daemon_port = s.getsockname()[1]

    daemon_url = f"http://127.0.0.1:{daemon_port}"
    env = {**os.environ, "PORT": str(daemon_port), "CAMOFOX_HEADLESS": "true"}
    daemon = subprocess.Popen(
        [shutil.which("node") or "node", str(cf_dir / "server.js")],
        cwd=str(cf_dir),
        env=env,
        stdout=subprocess.PIPE,
        stderr=subprocess.PIPE,
        text=True,
    )
    srv, base_url = _start_fixture_http_server()
    try:
        # Wait for daemon /health
        deadline = time.time() + 20
        ready = False
        while time.time() < deadline:
            chk = check_camofox_runtime(lambda k, d=None: daemon_url if k == "camofox_url" else d)
            if chk.ok and chk.mode == "daemon":
                ready = True
                break
            time.sleep(0.3)
        assert ready, f"Camofox daemon did not become healthy on {daemon_url}"

        run_id = "live_daemon_1"
        argv = camofox_mcp_argv(
            run_id=run_id,
            save_har_path=tmp_path,
            headless=True,
            get=lambda k, d=None: daemon_url if k == "camofox_url" else d,
        )
        _run_mcp_capture_flow(argv, base_url, tmp_path / run_id / "recording.har")
    finally:
        srv.shutdown()
        daemon.terminate()
        try:
            daemon.wait(timeout=10)
        except subprocess.TimeoutExpired:
            daemon.kill()
