#!/usr/bin/env python3
"""
Real headless Chrome & Edge PWA E2E verification for PwdMngr (Gate 1 + Gate 2 + Staging).

Browser Profile Policies:
- Chrome (`--browser chrome`): STRICTLY enforces dedicated profile `I:\\temp\\ChromeHermes`:
  - Checks BOTH lockfile AND Win32_Process before launching
  - Launches directly to chrome://version with --allow-chrome-scheme-url
  - Verifies #profile_path parent directory matches `I:\\temp\\ChromeHermes` BEFORE task navigation
  - Best-effort CDP Browser.close + unconditional process/lockfile/port release verification
- Edge (`--browser edge`): Uses an isolated temporary directory `I:\\temp\\EdgePwdMngrE2E`
  (never touches the user's ordinary Edge profile), verifies #profile_path on edge://version,
  shuts down only its owned msedge.exe process, and deletes the temporary directory on exit.

Backends:
- `--backend node` (default): local single-origin Node server (`tests/pwa_e2e_server.ts`)
- `--backend workerd`: real Cloudflare `workerd` (`npx wrangler dev --env staging --local`)
- `--url <URL>`: existing live HTTPS staging URL (e.g. `https://pwdmngr-staging.<subdomain>.workers.dev`)
"""

from __future__ import annotations

import argparse
import asyncio
import json
import os
import shutil
import socket
import subprocess
import sys
import time
import urllib.request
from pathlib import Path
from typing import Any

import websockets

CHROME_EXE = r"C:\Program Files\Google\Chrome\Application\chrome.exe"
CHROME_PROFILE_ROOT = r"I:\temp\ChromeHermes"
EDGE_EXE = r"C:\Program Files (x86)\Microsoft\Edge\Application\msedge.exe"
EDGE_TEMP_PROFILE_ROOT = r"I:\temp\EdgePwdMngrE2E"
REPO_ROOT = Path(__file__).resolve().parent.parent


def find_free_port() -> int:
    with socket.socket(socket.AF_INET, socket.SOCK_STREAM) as s:
        s.bind(("127.0.0.1", 0))
        return int(s.getsockname()[1])


def is_port_open(port: int) -> bool:
    with socket.socket(socket.AF_INET, socket.SOCK_STREAM) as s:
        s.settimeout(0.3)
        return s.connect_ex(("127.0.0.1", port)) == 0


def check_profile_in_use(
    proc_name: str,
    profile_root: str,
    profile_marker: str,
    filter_port: int | None = None,
) -> tuple[bool, list[str]]:
    lockfile = Path(profile_root) / "lockfile"
    lock_exists = lockfile.exists()

    ps_filter = f"$_.CommandLine -like '*{profile_marker}*'"
    if filter_port is not None:
        ps_filter += f" -and $_.CommandLine -like '*--remote-debugging-port={filter_port}*'"

    ps_cmd = (
        f"Get-CimInstance Win32_Process -Filter \"name='{proc_name}'\" | "
        f"Where-Object {{ {ps_filter} }} | "
        "Select-Object -ExpandProperty ProcessId"
    )
    proc = subprocess.run(
        ["powershell", "-NoProfile", "-Command", ps_cmd],
        capture_output=True,
        text=True,
        check=False,
    )
    pids = [line.strip() for line in proc.stdout.splitlines() if line.strip().isdigit()]
    return lock_exists, pids


def fetch_json(url: str, timeout: float = 5.0) -> Any:
    req = urllib.request.Request(url, headers={"user-agent": "PwdMngr-E2E/1.0"})
    with urllib.request.urlopen(req, timeout=timeout) as resp:
        return json.loads(resp.read().decode("utf-8"))


def post_json(url: str, payload: dict[str, Any], timeout: float = 5.0) -> Any:
    req = urllib.request.Request(
        url,
        data=json.dumps(payload).encode("utf-8"),
        headers={"content-type": "application/json", "user-agent": "PwdMngr-E2E/1.0"},
        method="POST",
    )
    with urllib.request.urlopen(req, timeout=timeout) as resp:
        return json.loads(resp.read().decode("utf-8"))


class CdpSession:
    def __init__(self, ws: websockets.ClientConnection):
        self.ws = ws
        self._next_id = 0

    async def send(self, method: str, params: dict[str, Any] | None = None) -> dict[str, Any]:
        self._next_id += 1
        req_id = self._next_id
        payload: dict[str, Any] = {"id": req_id, "method": method}
        if params:
            payload["params"] = params
        await self.ws.send(json.dumps(payload))
        while True:
            raw = await self.ws.recv()
            msg = json.loads(raw)
            if msg.get("id") == req_id:
                if "error" in msg:
                    raise RuntimeError(f"CDP error on {method}: {msg['error']}")
                return msg.get("result", {})

    async def eval_js(self, expr: str, await_promise: bool = True) -> Any:
        res = await self.send(
            "Runtime.evaluate",
            {
                "expression": expr,
                "returnByValue": True,
                "awaitPromise": await_promise,
            },
        )
        if "exceptionDetails" in res:
            raise RuntimeError(f"JS exception: {json.dumps(res['exceptionDetails'])}")
        return res.get("result", {}).get("value")


async def wait_until(
    cdp: CdpSession,
    description: str,
    expr: str,
    timeout_sec: float = 15.0,
    interval_sec: float = 0.15,
) -> Any:
    deadline = time.monotonic() + timeout_sec
    last_val = None
    while time.monotonic() < deadline:
        last_val = await cdp.eval_js(expr)
        if last_val:
            return last_val
        await asyncio.sleep(interval_sec)
    raise AssertionError(f"Timed out waiting for: {description} (last={last_val!r})")


def start_backend(backend: str, explicit_url: str | None) -> tuple[str, subprocess.Popen[str] | None]:
    if explicit_url:
        return explicit_url.rstrip("/"), None

    if backend == "workerd":
        port = find_free_port()
        url = f"http://localhost:{port}"
        npx_exe = "npx.cmd" if os.name == "nt" else "npx"
        proc = subprocess.Popen(
            [
                npx_exe,
                "wrangler",
                "dev",
                "--env",
                "staging",
                "--local",
                "--ip",
                "127.0.0.1",
                "--port",
                str(port),
            ],
            cwd=str(REPO_ROOT / "worker"),
            stdout=subprocess.DEVNULL,
            stderr=subprocess.DEVNULL,
            text=True,
        )
        deadline = time.monotonic() + 30.0
        while time.monotonic() < deadline:
            try:
                health = fetch_json(f"http://127.0.0.1:{port}/api/health", timeout=1.0)
                if health.get("ok") is True:
                    return url, proc
            except Exception:
                pass
            time.sleep(0.25)
        proc.terminate()
        raise RuntimeError(f"wrangler dev (workerd) did not become healthy on {url}")

    # Default: lightweight single-origin Node E2E server
    proc = subprocess.Popen(
        ["node", str(REPO_ROOT / "tests" / "pwa_e2e_server.ts")],
        cwd=str(REPO_ROOT),
        stdout=subprocess.PIPE,
        stderr=subprocess.PIPE,
        text=True,
    )
    assert proc.stdout is not None
    ready_line = proc.stdout.readline().strip()
    if not ready_line:
        stderr_out = proc.stderr.read() if proc.stderr else ""
        raise RuntimeError(f"E2E server failed to start: {stderr_out}")
    ready_info = json.loads(ready_line)
    return str(ready_info["url"]).rstrip("/"), proc


async def run_e2e(
    browser: str = "chrome",
    backend: str = "node",
    explicit_url: str | None = None,
    disable_extensions: bool = False,
) -> dict[str, Any]:
    if browser == "edge":
        browser_exe = EDGE_EXE
        proc_name = "msedge.exe"
        profile_root = EDGE_TEMP_PROFILE_ROOT
        profile_marker = "EdgePwdMngrE2E"
        version_url = "edge://version"
        clean_temp_profile = True
    else:
        browser_exe = CHROME_EXE
        proc_name = "chrome.exe"
        profile_root = CHROME_PROFILE_ROOT
        profile_marker = "ChromeHermes"
        version_url = "chrome://version"
        clean_temp_profile = False

    if not Path(browser_exe).exists():
        raise RuntimeError(f"Browser executable not found at {browser_exe}")

    # 1. Pre-launch browser profile lock & process check
    lock_exists, existing_pids = check_profile_in_use(proc_name, profile_root, profile_marker)
    if lock_exists or existing_pids:
        raise RuntimeError(
            f"BLOCKED: Profile {profile_root} is currently in use "
            f"(lockfile={lock_exists}, pids={existing_pids}). Close its windows first."
        )
    if clean_temp_profile and Path(profile_root).exists():
        shutil.rmtree(profile_root, ignore_errors=True)
    if clean_temp_profile:
        Path(profile_root).mkdir(parents=True, exist_ok=True)

    # 2. Start backend (or target live staging URL)
    app_url, server_proc = start_backend(backend, explicit_url)
    has_node_logs = explicit_url is None and backend == "node"

    cdp_port = find_free_port()
    profile_arg = profile_root.replace("\\", "/")
    browser_args = [
        browser_exe,
        "--headless=new",
        f"--user-data-dir={profile_arg}",
        f"--remote-debugging-port={cdp_port}",
        "--no-first-run",
        "--no-default-browser-check",
        "--disable-gpu",
        "--window-size=1280,900",
        "--allow-chrome-scheme-url",
    ]
    if disable_extensions:
        browser_args.append("--disable-extensions")
    browser_args.append(version_url)

    browser_proc = subprocess.Popen(
        browser_args,
        stdout=subprocess.DEVNULL,
        stderr=subprocess.PIPE,
        text=True,
    )

    test_err: BaseException | None = None
    cleanup_errors: list[str] = []
    report: dict[str, Any] = {
        "browserTarget": browser,
        "backend": "remote" if explicit_url else backend,
        "targetOrigin": app_url,
    }
    browser_ws_url: str | None = None
    created_account_id: str | None = None

    try:
        # Wait for CDP HTTP endpoint to expose version page target
        version_target: dict[str, Any] | None = None
        deadline = time.monotonic() + 20.0
        while time.monotonic() < deadline:
            try:
                ver_info = fetch_json(f"http://127.0.0.1:{cdp_port}/json/version", timeout=1.0)
                browser_ws_url = ver_info.get("webSocketDebuggerUrl")
                targets = fetch_json(f"http://127.0.0.1:{cdp_port}/json/list", timeout=1.0)
                for t in targets:
                    u = str(t.get("url", ""))
                    if t.get("type") == "page" and (
                        u.startswith("chrome://version") or u.startswith("edge://version")
                    ):
                        version_target = t
                        break
                if version_target:
                    break
            except Exception:
                pass
            await asyncio.sleep(0.2)

        if not version_target or not version_target.get("webSocketDebuggerUrl"):
            raise RuntimeError(f"Could not locate {version_url} CDP page target")

        # 3. Verify effective profile path BEFORE navigating to any task page!
        async with websockets.connect(version_target["webSocketDebuggerUrl"], max_size=8_000_000) as ws:
            cdp = CdpSession(ws)
            await cdp.send("Page.enable")
            await cdp.send("Runtime.enable")
            await cdp.send("Network.enable")

            ver_meta = fetch_json(f"http://127.0.0.1:{cdp_port}/json/version", timeout=2.0)
            report["browserVersion"] = ver_meta.get("Browser", "unknown")

            # Enable CTAP2.1 Virtual Authenticator with PRF + UV for Gate 2 A14/A15 E2E!
            await cdp.send("WebAuthn.enable", {"enableUI": False})
            auth_added = await cdp.send(
                "WebAuthn.addVirtualAuthenticator",
                {
                    "options": {
                        "protocol": "ctap2",
                        "ctap2Version": "ctap2_1",
                        "transport": "internal",
                        "hasResidentKey": True,
                        "hasUserVerification": True,
                        "hasPrf": True,
                        "automaticPresenceSimulation": True,
                        "isUserVerified": True,
                    }
                },
            )
            virtual_auth_id: str | None = auth_added.get("authenticatorId")

            profile_path = await wait_until(
                cdp,
                f"#profile_path on {version_url}",
                "(() => { const el = document.querySelector('#profile_path'); return el ? el.textContent.trim() : ''; })()",
            )
            parent_dir = os.path.normcase(os.path.normpath(os.path.dirname(profile_path)))
            expected_root = os.path.normcase(os.path.normpath(profile_root))
            if parent_dir != expected_root:
                raise AssertionError(
                    f"Effective profile parent {parent_dir!r} != allowed root {expected_root!r} (profile_path={profile_path!r})"
                )
            report["verifiedProfilePath"] = profile_path

            # 4. Navigate to the target PWA origin
            await cdp.send("Page.navigate", {"url": app_url})
            await wait_until(
                cdp,
                "PWA root loaded on target origin",
                f"""(() => {{
                    try {{
                        return window.location.origin === {json.dumps(app_url)}
                            && document.readyState === 'complete'
                            && !!document.querySelector('#app h1');
                    }} catch {{ return false; }}
                }})()""",
            )

            # Clear any leftover localStorage state before running test
            await cdp.eval_js("try { localStorage.clear(); } catch {}")

            # Wait for /api/health capability probe to recognize staging allowTestBootstrap=true (locale-independent)
            await wait_until(
                cdp,
                "Staging /api/health capability applied (Bootstrap button visible & synthetic pass filled)",
                """(() => {
                    const connectCard = document.querySelectorAll('section.card')[1];
                    const bootBtn = connectCard?.querySelector(':scope > .row > button.primary');
                    const pw = connectCard?.querySelector('input[type="password"]');
                    return !!bootBtn && getComputedStyle(bootBtn).display !== 'none' && !!pw && pw.value.length > 0;
                })()""",
            )

            # 5. Pre-unlock offline EN/RU i18n & Light/Dark theme switching (ends in English for deterministic assertions)
            i18n_theme = await cdp.eval_js(
                """(() => {
                    const selects = [...document.querySelectorAll('section.card select')];
                    const langSel = selects[0];
                    const themeSel = selects[1];
                    langSel.value = 'ru';
                    langSel.dispatchEvent(new Event('change'));
                    const ruLang = document.documentElement.lang;
                    const ruTitle = document.querySelector('h1').textContent;
                    const ruSummary = document.querySelector('section.card details summary').textContent;
                    const ruStatus = document.querySelector('p.muted').textContent;

                    themeSel.value = 'dark';
                    themeSel.dispatchEvent(new Event('change'));
                    const darkTheme = document.documentElement.dataset.theme;

                    langSel.value = 'en';
                    langSel.dispatchEvent(new Event('change'));
                    themeSel.value = 'light';
                    themeSel.dispatchEvent(new Event('change'));
                    return {
                        ruLang,
                        ruTitle,
                        ruSummary,
                        ruStatus,
                        darkTheme,
                        enLang: document.documentElement.lang,
                        lightTheme: document.documentElement.dataset.theme,
                    };
                })()"""
            )
            assert i18n_theme["ruLang"] == "ru", i18n_theme
            assert "Онлайн-вход" in i18n_theme["ruSummary"], i18n_theme
            assert "Нет подключения" in i18n_theme["ruStatus"], i18n_theme
            assert i18n_theme["enLang"] == "en", i18n_theme
            assert i18n_theme["darkTheme"] == "dark", i18n_theme
            assert i18n_theme["lightTheme"] == "light", i18n_theme
            report["i18nAndTheme"] = i18n_theme

            # 5a. Verify [hidden] elements and non-workable buttons are actually display:none before connect
            pre_unlock_hidden = await cdp.eval_js(
                """(() => {
                    const shell = document.querySelector('.vault-shell');
                    const hiddenNodes = [...document.querySelectorAll('[hidden]')];
                    const leaked = hiddenNodes
                        .filter(el => getComputedStyle(el).display !== 'none')
                        .map(el => el.className || el.tagName);
                    const connectCard = document.querySelectorAll('section.card')[1];
                    const visibleConnectBtns = [...connectCard.querySelectorAll(':scope > .row > button')]
                        .filter(b => getComputedStyle(b).display !== 'none')
                        .map(b => b.textContent.trim());
                    const detailsEl = connectCard.querySelector('details');
                    const detailsCollapsedOnStaging = !detailsEl.open;
                    detailsEl.open = true;
                    const visibleAuthBtnsWhenEmpty = [...detailsEl.querySelectorAll('button')]
                        .filter(b => getComputedStyle(b).display !== 'none')
                        .map(b => b.textContent.trim());
                    detailsEl.open = false;
                    return {
                        shellHidden: !!shell?.hidden,
                        shellDisplay: shell ? getComputedStyle(shell).display : null,
                        leaked,
                        visibleConnectBtns,
                        detailsCollapsedOnStaging,
                        visibleAuthBtnsWhenEmpty,
                    };
                })()"""
            )
            assert pre_unlock_hidden["shellHidden"] is True, pre_unlock_hidden
            assert pre_unlock_hidden["shellDisplay"] == "none", pre_unlock_hidden
            assert pre_unlock_hidden["leaked"] == [], pre_unlock_hidden
            assert pre_unlock_hidden["visibleConnectBtns"] == ["Bootstrap Synthetic Account"], pre_unlock_hidden
            assert pre_unlock_hidden["detailsCollapsedOnStaging"] is True, pre_unlock_hidden
            assert pre_unlock_hidden["visibleAuthBtnsWhenEmpty"] == [], pre_unlock_hidden

            # 5b. Verify failed online sign-in releases exclusive tab lock (no false tabLockBlocked on retry!)
            auth_retry_btns = await cdp.eval_js(
                """(() => {
                    const detailsEl = document.querySelector('section.card details');
                    detailsEl.open = true;
                    const [userInp, invInp] = detailsEl.querySelectorAll('input');
                    userInp.value = 'nonexistent-e2e-user';
                    userInp.dispatchEvent(new Event('input'));
                    const visibleAfterUser = [...detailsEl.querySelectorAll('button')]
                        .filter(b => getComputedStyle(b).display !== 'none')
                        .map(b => b.textContent.trim());
                    detailsEl.querySelectorAll('button')[0].click();
                    return { visibleAfterUser, inviteEmpty: invInp.value === '' };
                })()"""
            )
            assert auth_retry_btns == {"visibleAfterUser": ["Online sign in"], "inviteEmpty": True}, auth_retry_btns
            first_err = await wait_until(
                cdp,
                "First failed sign-in returns Account not found.",
                "(() => { const t = document.querySelector('.banner-warn')?.textContent?.trim() || ''; return t ? t : ''; })()",
            )
            assert first_err == "Account not found.", first_err
            await cdp.eval_js(
                """(() => {
                    document.querySelector('.banner-warn').textContent = '';
                    document.querySelector('section.card details button').click();
                })()"""
            )
            second_err = await wait_until(
                cdp,
                "Second failed sign-in also returns Account not found. (tab lock cleanly released!)",
                "(() => { const t = document.querySelector('.banner-warn')?.textContent?.trim() || ''; return t ? t : ''; })()",
            )
            assert second_err == "Account not found.", second_err
            await cdp.eval_js(
                """(() => {
                    const detailsEl = document.querySelector('section.card details');
                    const userInp = detailsEl.querySelector('input');
                    userInp.value = '';
                    userInp.dispatchEvent(new Event('input'));
                    detailsEl.open = false;
                    document.querySelector('.banner-warn').textContent = '';
                })()"""
            )

            # 6. Service Worker registration & full offline precache verification (WASM + workers + icons)
            sw_info = await wait_until(
                cdp,
                "Service Worker active and controlling page with full WASM precache",
                """(async () => {
                    if (!('serviceWorker' in navigator)) return null;
                    const reg = await navigator.serviceWorker.getRegistration();
                    if (!reg || !reg.active || !navigator.serviceWorker.controller) return null;
                    const names = await caches.keys();
                    if (names.length === 0) return null;
                    const cache = await caches.open(names[0]);
                    const keys = (await cache.keys()).map(r => new URL(r.url).pathname);
                    const hasCore = keys.some(k => k.includes('ClientCore-'));
                    const hasKdf = keys.some(k => k.includes('ak0_wasm_kdf-'));
                    const hasOcr = keys.some(k => k.includes('ocrWorker-'));
                    if (!hasCore || !hasKdf || !hasOcr) return null;
                    return { scriptURL: reg.active.scriptURL, cacheName: names[0], cachedCount: keys.length };
                })()""",
                timeout_sec=15.0,
            )
            report["serviceWorker"] = sw_info

            # 7. Bootstrap synthetic account & verify Worker + ClientCore.wasm initialize to Mode: Locked
            await cdp.eval_js(
                """(() => {
                    const btn = [...document.querySelectorAll('button')].find(b => b.textContent.trim() === 'Bootstrap Synthetic Account');
                    btn.click();
                })()"""
            )
            boot_status = await wait_until(
                cdp,
                "Mode: Locked after Bootstrap",
                "(() => { const t = document.querySelector('p.muted')?.textContent || ''; return t.includes('Mode: Locked') ? t : ''; })()",
            )
            report["bootstrapStatus"] = boot_status
            locked_btns = await cdp.eval_js(
                """(() => {
                    const connectCard = document.querySelectorAll('section.card')[1];
                    return [...connectCard.querySelectorAll(':scope > .row > button')]
                        .filter(b => getComputedStyle(b).display !== 'none')
                        .map(b => b.textContent.trim());
                })()"""
            )
            assert locked_btns == ["Unlock", "Online", "Sync now", "Sign out"], locked_btns
            created_account_id = await cdp.eval_js(
                "(() => { try { return JSON.parse(localStorage.getItem('pwdmngr:v1:active-profile') || '{}').accountId || null; } catch { return null; } })()"
            )

            # 8. Unlock via real Web Worker + disposable ak0_wasm_kdf.wasm + navigator.locks + IndexedDB
            await cdp.eval_js(
                """(() => {
                    const btn = [...document.querySelectorAll('button')].find(b => b.textContent.trim() === 'Unlock');
                    btn.click();
                })()"""
            )
            unlock_status = await wait_until(
                cdp,
                "Mode: Unlocked with Argon2id timing",
                """(() => {
                    const t = document.querySelector('p.muted')?.textContent || '';
                    const shell = document.querySelector('.vault-shell');
                    return (t.includes('Mode: Unlocked') && t.includes('Argon2id:') && shell && !shell.hidden) ? t : '';
                })()""",
                timeout_sec=20.0,
            )
            report["unlockStatus"] = unlock_status

            # 8b. Verify conditional empty banners/cards inside .vault-shell and non-workable buttons stay hidden
            post_unlock_hidden = await cdp.eval_js(
                """(() => {
                    const hiddenNodes = [...document.querySelectorAll('.vault-shell [hidden]')];
                    const leaked = hiddenNodes
                        .filter(el => getComputedStyle(el).display !== 'none')
                        .map(el => el.className || el.tagName);
                    const connectCard = document.querySelectorAll('section.card')[1];
                    const visibleConnectBtns = [...connectCard.querySelectorAll(':scope > .row > button')]
                        .filter(b => getComputedStyle(b).display !== 'none')
                        .map(b => b.textContent.trim());
                    return { hiddenCount: hiddenNodes.length, leaked, visibleConnectBtns };
                })()"""
            )
            assert post_unlock_hidden["hiddenCount"] >= 4, post_unlock_hidden
            assert post_unlock_hidden["leaked"] == [], post_unlock_hidden
            assert post_unlock_hidden["visibleConnectBtns"] == [
                "Lock",
                "Online",
                "Sync now",
                "Banks",
                "Backup & Restore",
                "Device auth",
                "Timers",
                "Diagnostics",
                "Sign out",
            ], post_unlock_hidden

            # 9. Create WebsiteLogin entry with Cyrillic title + Offline CSPRNG Password Generator <dialog>
            await cdp.eval_js(
                """(() => {
                    const btn = [...document.querySelectorAll('button')].find(b => b.textContent.trim() === 'New entry');
                    btn.click();
                })()"""
            )
            await wait_until(
                cdp,
                "Entry editor rendered",
                "(() => !!document.querySelector('input[placeholder=\"Title *\"]'))()",
            )
            await cdp.eval_js(
                """(() => {
                    const titleInp = document.querySelector('input[placeholder="Title *"]');
                    titleInp.value = 'Альфа Почта — Synthetic';
                    titleInp.dispatchEvent(new Event('input'));
                    const editorInputs = [...document.querySelectorAll('.form-grid input[type="text"]')];
                    editorInputs[0].value = 'https://mail.example.invalid';
                    editorInputs[0].dispatchEvent(new Event('input'));
                    editorInputs[1].value = 'user_e2e_synthetic';
                    editorInputs[1].dispatchEvent(new Event('input'));
                    const genBtn = [...document.querySelectorAll('.form-grid button')].find(b => b.textContent.trim() === 'Generate');
                    genBtn.click();
                })()"""
            )
            canary_pw = await wait_until(
                cdp,
                "Password generator dialog produced candidate",
                """(() => {
                    const dlg = document.querySelector('dialog[open]');
                    const code = dlg?.querySelector('.gen-candidate')?.textContent?.trim() || '';
                    return code.length >= 15 ? code : '';
                })()""",
            )
            assert len(canary_pw) == 15

            await cdp.eval_js(
                """(() => {
                    const dlg = document.querySelector('dialog[open]');
                    const useBtn = [...dlg.querySelectorAll('button')].find(b => b.textContent.trim() === 'Use');
                    useBtn.click();
                })()"""
            )
            await wait_until(
                cdp,
                "Password applied to editor input and dialog closed",
                f"""(() => {{
                    const pwInp = document.querySelector('.form-grid input[type="password"]');
                    return !document.querySelector('dialog[open]') && pwInp && pwInp.value === {json.dumps(canary_pw)};
                }})()""",
            )
            await cdp.eval_js(
                """(() => {
                    const saveBtn = [...document.querySelectorAll('.vault-shell button')].find(b => b.textContent.trim() === 'Save');
                    saveBtn.click();
                })()"""
            )
            synced_status = await wait_until(
                cdp,
                "Entry saved and synced to Worker (Seq: 1, Outbox: 0)",
                """(() => {
                    const t = document.querySelector('p.muted')?.textContent || '';
                    const rows = document.querySelectorAll('ul.list li.entry-row').length;
                    return (rows >= 1 && t.includes('Outbox: 0') && !t.includes('Seq: 0')) ? t : '';
                })()""",
            )
            report["syncedStatus"] = synced_status

            # 10. Live EN/RU search (Cyrillic lowercase normalization)
            search_res = await cdp.eval_js(
                """(async () => {
                    const inp = document.querySelector('input[placeholder*="Search"]');
                    const waitTick = () => new Promise(r => setTimeout(r, 120));
                    inp.value = 'альфа';
                    inp.dispatchEvent(new Event('input'));
                    await waitTick();
                    const matchCount = document.querySelectorAll('ul.list li.entry-row').length;

                    inp.value = 'zzz-no-match-999';
                    inp.dispatchEvent(new Event('input'));
                    await waitTick();
                    const missCount = document.querySelectorAll('ul.list li.entry-row').length;

                    inp.value = '';
                    inp.dispatchEvent(new Event('input'));
                    await waitTick();
                    const resetCount = document.querySelectorAll('ul.list li.entry-row').length;
                    return { matchCount, missCount, resetCount };
                })()"""
            )
            assert search_res == {"matchCount": 1, "missCount": 0, "resetCount": 1}, search_res
            report["searchCheck"] = search_res

            # 11. Open Detail View -> secret masked by default, Reveal shows canary, Hide masks again
            await cdp.eval_js("document.querySelector('ul.list li.entry-row button').click()")
            await wait_until(cdp, "Detail view rendered", "(() => !!document.querySelector('.detail-grid'))()")
            mask_check = await cdp.eval_js(
                f"""(() => {{
                    const canary = {json.dumps(canary_pw)};
                    const textBefore = document.body.innerText;
                    const maskedBefore = textBefore.includes('••••••••••••') && !textBefore.includes(canary);
                    const revealBtn = [...document.querySelectorAll('.detail-grid button')].find(b => b.textContent.trim() === 'Reveal');
                    revealBtn.click();
                    const revealedAfter = document.body.innerText.includes(canary);
                    revealBtn.click();
                    const maskedAgain = !document.body.innerText.includes(canary);
                    return {{ maskedBefore, revealedAfter, maskedAgain }};
                }})()"""
            )
            assert mask_check == {"maskedBefore": True, "revealedAfter": True, "maskedAgain": True}, mask_check
            report["detailMaskCheck"] = mask_check

            # 12. Local Diagnostics panel (R5: zero canary secrets!)
            await cdp.eval_js(
                """(() => {
                    const btn = [...document.querySelectorAll('button')].find(b => b.textContent.trim() === 'Diagnostics');
                    btn.click();
                })()"""
            )
            diag_text = await wait_until(
                cdp,
                "Diagnostics panel rendered",
                """(() => {
                    const pre = document.querySelector('.vault-shell pre');
                    return pre && pre.textContent.includes('"mode"') ? pre.textContent : '';
                })()""",
            )
            assert canary_pw not in diag_text, "R5 VIOLATION: canary password leaked into Diagnostics UI!"
            assert "SyntheticЁMaster#2026!" not in diag_text, "R5 VIOLATION: master passphrase leaked into Diagnostics UI!"
            report["diagnosticsClean"] = True

            # 12b. Gate 2 Real Browser Offline Card OCR (HTML <canvas> font rendering -> PNG File -> AK0 suggestions)
            await cdp.eval_js(
                """(() => {
                    const btn = [...document.querySelectorAll('button')].find(b => b.textContent.trim() === 'Banks');
                    btn.click();
                })()"""
            )
            await wait_until(
                cdp,
                "Bank manager rendered",
                """(() => !!document.querySelector('input[placeholder="New bank name (EN/RU)"]'))()""",
            )
            await cdp.eval_js(
                """(() => {
                    const inp = document.querySelector('input[placeholder="New bank name (EN/RU)"]');
                    inp.value = 'Nordic Bank';
                    const addBtn = [...document.querySelectorAll('.vault-shell button')].find(b => b.textContent.trim() === 'Add bank');
                    addBtn.click();
                })()"""
            )
            await wait_until(
                cdp,
                "Active bank Nordic Bank saved",
                """(() => [...document.querySelectorAll('.vault-shell input')].some(i => i.value === 'Nordic Bank'))()""",
            )
            await cdp.eval_js(
                """(() => {
                    const sels = [...document.querySelectorAll('.vault-shell select')];
                    const newTypeSel = sels.find(s => [...s.options].some(o => o.value === 'PaymentCard' && o.textContent.startsWith('+')));
                    newTypeSel.value = 'PaymentCard';
                    const newBtn = [...document.querySelectorAll('button')].find(b => b.textContent.trim() === 'New entry');
                    newBtn.click();
                })()"""
            )
            await wait_until(
                cdp,
                "Payment card editor with offline OCR input rendered",
                """(() => !!document.querySelector('input.card-ocr-file-input'))()""",
            )
            await cdp.eval_js(
                """(async () => {
                    const canvas = document.createElement('canvas');
                    canvas.width = 640;
                    canvas.height = 404;
                    const ctx = canvas.getContext('2d');
                    ctx.fillStyle = '#142038';
                    ctx.fillRect(0, 0, 640, 404);
                    ctx.fillStyle = '#f4f7ff';
                    ctx.font = 'bold 28px "Consolas", "Courier New", monospace';
                    ctx.fillText('NORDIC BANK', 36, 68);
                    ctx.font = 'bold 34px "Consolas", "Courier New", monospace';
                    ctx.fillText('4532 0151 1283 0366', 36, 204);
                    ctx.font = 'bold 24px "Consolas", "Courier New", monospace';
                    ctx.fillText('VALID THRU 08/29', 36, 268);
                    ctx.font = 'bold 28px "Consolas", "Courier New", monospace';
                    ctx.fillText('ELENA MOROZOVA', 36, 350);
                    const blob = await new Promise(res => canvas.toBlob(res, 'image/png'));
                    const file = new File([blob], 'synthetic-card.png', { type: 'image/png' });
                    const dt = new DataTransfer();
                    dt.items.add(file);
                    const fileInp = document.querySelector('input.card-ocr-file-input');
                    fileInp.files = dt.files;
                    fileInp.dispatchEvent(new Event('change'));
                })()"""
            )
            ocr_banner_text = await wait_until(
                cdp,
                "Real browser offline OCR suggestion banner rendered",
                """(() => {
                    const b = document.querySelector('.ocr-suggestion-banner');
                    return (b && !b.hidden) ? b.textContent.trim() : '';
                })()""",
                timeout_sec=15.0,
            )
            assert "0366" in ocr_banner_text, f"Unexpected OCR banner: {ocr_banner_text!r}"
            ocr_applied = await cdp.eval_js(
                """(() => {
                    const applyBtn = [...document.querySelectorAll('.ocr-suggestion-banner button')]
                        .find(b => b.textContent.trim() === 'Apply suggestions');
                    applyBtn.click();
                    const labels = [...document.querySelectorAll('.form-grid label')];
                    const valAfter = (labelText) => {
                        const lbl = labels.find(l => l.textContent.trim() === labelText);
                        if (!lbl) return '';
                        const next = lbl.nextElementSibling;
                        if (!next) return '';
                        if (next.tagName === 'SELECT' || next.tagName === 'INPUT') return next.value;
                        const inp = next.querySelector('input');
                        return inp ? inp.value : '';
                    };
                    const cancelBtn = [...document.querySelectorAll('.vault-shell button')]
                        .find(b => b.textContent.trim().startsWith('Cancel'));
                    cancelBtn.click();
                    return {
                        cardNumber: valAfter('Card number'),
                        expiration: valAfter('Expiration (MM/YY)'),
                        cardholder: valAfter('Cardholder'),
                        bankSelected: valAfter('Bank (A16)') !== '',
                        cvv: valAfter('CVV (manual)'),
                        pin: valAfter('PIN (manual)'),
                    };
                })()"""
            )
            assert ocr_applied["cardNumber"] == "4532 0151 1283 0366", ocr_applied
            assert ocr_applied["expiration"] == "08/29", ocr_applied
            assert ocr_applied["bankSelected"] is True, ocr_applied
            assert ocr_applied["cvv"] == "" and ocr_applied["pin"] == "", ocr_applied
            report["browserOfflineCardOcr"] = {
                "banner": ocr_banner_text,
                "applied": ocr_applied,
            }

            # 12c. Gate 2 Real Browser WebAuthn PRF Device Auth Enrollment (A14/A15)!
            await cdp.eval_js(
                """(() => {
                    const btn = [...document.querySelectorAll('button')].find(b => b.textContent.trim() === 'Device auth');
                    btn.click();
                })()"""
            )
            await wait_until(
                cdp,
                "Device auth enrollment form rendered on verified platform",
                """(() => [...document.querySelectorAll('.vault-shell button')].some(b => b.textContent.trim() === 'Enable device authentication'))()""",
            )
            await cdp.eval_js(
                """(() => {
                    const pwInp = document.querySelector('.vault-shell input[type="password"]');
                    pwInp.value = 'SyntheticЁMaster#2026!';
                    const chk = document.querySelector('.vault-shell .form-grid input[type="checkbox"]');
                    chk.checked = true;
                    const enBtn = [...document.querySelectorAll('.vault-shell button')].find(b => b.textContent.trim() === 'Enable device authentication');
                    enBtn.click();
                })()"""
            )
            await wait_until(
                cdp,
                "WebAuthn PRF device authentication enrolled",
                """(() => (document.querySelector('.vault-shell')?.textContent || '').includes('Status: Enabled on this device'))()""",
                timeout_sec=15.0,
            )

            # 13. Lock vault -> TRUE AIRPLANE MODE (CDP Network offline=True) -> Cold Reload from SW Cache
            #     -> Offline Unlock with WebAuthn PRF -> Decrypt IndexedDB -> Offline Export with Device Auth!
            await cdp.eval_js(
                """(() => {
                    const btn = [...document.querySelectorAll('button')].find(b => b.textContent.trim() === 'Lock');
                    btn.click();
                })()"""
            )
            await wait_until(
                cdp,
                "Mode: Locked after Lock click",
                "(() => (document.querySelector('p.muted')?.textContent || '').includes('Mode: Locked') && document.querySelector('.vault-shell').hidden)()",
            )

            # Enable TRUE browser-level Airplane Mode (offline=True) BEFORE cold reload!
            await cdp.send(
                "Network.emulateNetworkConditions",
                {
                    "offline": True,
                    "latency": 0,
                    "downloadThroughput": 0,
                    "uploadThroughput": 0,
                },
            )
            await cdp.send("Page.reload", {"ignoreCache": False})
            await wait_until(
                cdp,
                "Cold reload served 100% from Service Worker Cache in Airplane Mode",
                """(() => {
                    try {
                        const t = document.querySelector('p.muted')?.textContent || '';
                        const daBtn = [...document.querySelectorAll('button')].find(b => b.textContent.trim() === 'Unlock with device auth');
                        return document.readyState === 'complete' && t.includes('Mode: Locked') && daBtn && !daBtn.hidden;
                    } catch { return false; }
                })()""",
                timeout_sec=15.0,
            )

            await cdp.eval_js(
                """(() => {
                    const daBtn = [...document.querySelectorAll('button')].find(b => b.textContent.trim() === 'Unlock with device auth');
                    daBtn.click();
                })()"""
            )
            reloaded_title = await wait_until(
                cdp,
                "Persisted Cyrillic entry decrypted in TRUE AIRPLANE MODE via WebAuthn PRF",
                """(() => {
                    const row = document.querySelector('ul.list li.entry-row strong');
                    return row ? row.textContent : '';
                })()""",
                timeout_sec=20.0,
            )
            assert "Альфа Почта — Synthetic" in reloaded_title, f"Unexpected reloaded title: {reloaded_title}"
            report["coldReloadPersistedTitle"] = reloaded_title
            report["airplaneModeSwLaunchAndPrfUnlock"] = True

            # Verify offline Backup Export with Device Auth in Airplane Mode (A13/A14)
            await cdp.eval_js(
                """(() => {
                    const btn = [...document.querySelectorAll('button')].find(b => b.textContent.trim() === 'Backup & Restore');
                    btn.click();
                })()"""
            )
            await wait_until(
                cdp,
                "Export with device auth button visible in Backup panel",
                """(() => [...document.querySelectorAll('.vault-shell button')].some(b => b.textContent.trim() === 'Export with device auth'))()""",
            )
            await cdp.eval_js(
                """(() => {
                    const modeSel = document.querySelector('.vault-shell .subcard select');
                    modeSel.value = 'plaintext';
                    modeSel.dispatchEvent(new Event('change'));
                    const ackChk = document.querySelector('.vault-shell .subcard input[type="checkbox"]');
                    ackChk.checked = true;
                    const expBtn = [...document.querySelectorAll('.vault-shell button')].find(b => b.textContent.trim() === 'Export with device auth');
                    expBtn.click();
                })()"""
            )
            await wait_until(
                cdp,
                "Offline backup export succeeded via WebAuthn PRF device auth in Airplane Mode",
                """(() => {
                    const btn = [...document.querySelectorAll('.vault-shell button')].find(b => b.textContent.trim() === 'Yes, I saved the file');
                    return btn && !btn.closest('.reminder-banner').hidden;
                })()""",
                timeout_sec=15.0,
            )
            report["offlineDeviceAuthBackupExport"] = True

            # Disable Device Auth while unlocked in Airplane Mode (A15: zero extra prompt!)
            await cdp.eval_js(
                """(() => {
                    const btn = [...document.querySelectorAll('button')].find(b => b.textContent.trim() === 'Device auth');
                    btn.click();
                })()"""
            )
            await wait_until(
                cdp,
                "Disable device auth button visible",
                """(() => [...document.querySelectorAll('.vault-shell button')].some(b => b.textContent.trim() === 'Disable device authentication'))()""",
            )
            await cdp.eval_js(
                """(() => {
                    const btn = [...document.querySelectorAll('.vault-shell button')].find(b => b.textContent.trim() === 'Disable device authentication');
                    btn.click();
                })()"""
            )
            await wait_until(
                cdp,
                "Device authentication disabled without extra prompt",
                """(() => (document.querySelector('.vault-shell')?.textContent || '').includes('Status: Off'))()""",
            )
            report["deviceAuthDisabledCleanly"] = True

            # Restore online before sign-out & cleanup
            await cdp.send(
                "Network.emulateNetworkConditions",
                {
                    "offline": False,
                    "latency": 0,
                    "downloadThroughput": -1,
                    "uploadThroughput": -1,
                },
            )

            if virtual_auth_id:
                await cdp.send("WebAuthn.removeVirtualAuthenticator", {"authenticatorId": virtual_auth_id})

            # 14. Sign Out cleanly so browser profile has zero leftover account profile or IDB data
            await cdp.eval_js(
                """(() => {
                    const btn = [...document.querySelectorAll('button')].find(b => b.textContent.trim() === 'Sign out');
                    btn.click();
                })()"""
            )
            signed_out = await wait_until(
                cdp,
                "Mode: SignedOut & profile cleared",
                """(() => {
                    const t = document.querySelector('p.muted')?.textContent || '';
                    const prof = localStorage.getItem('pwdmngr:v1:active-profile');
                    return (t.includes('Mode: SignedOut') && prof === null) ? t : '';
                })()""",
            )
            report["signOutStatus"] = signed_out

            # 15. Verify Worker privacy-safe logs have ZERO canary secrets (R5) when using Node E2E server
            if has_node_logs:
                logs_resp = fetch_json(f"{app_url}/__e2e/logs")
                logs_json = json.dumps(logs_resp)
                assert len(logs_resp["logs"]) >= 3, f"Expected >= 3 Worker logs, got {len(logs_resp['logs'])}"
                assert canary_pw not in logs_json, "R5 VIOLATION: canary password in Worker logs!"
                assert "SyntheticЁMaster#2026!" not in logs_json, "R5 VIOLATION: master passphrase in Worker logs!"
                assert "Альфа Почта" not in logs_json, "R5 VIOLATION: entry title in Worker logs!"
                report["workerLogCount"] = len(logs_resp["logs"])
                report["workerLogsClean"] = True

    except BaseException as exc:
        test_err = exc
    finally:
        # Clean up temporary synthetic account on remote/workerd staging server
        if created_account_id and not has_node_logs:
            try:
                post_json(
                    f"{app_url}/api/test/admin-action",
                    {"action": "delete_account", "accountId": created_account_id},
                    timeout=5.0,
                )
            except Exception:
                pass

        # Best-effort CDP Browser.close (isolated to OSError / WebSocketException)
        if browser_ws_url:
            try:
                async with websockets.connect(browser_ws_url, open_timeout=2, close_timeout=2) as bws:
                    await bws.send(json.dumps({"id": 1, "method": "Browser.close"}))
                    try:
                        await asyncio.wait_for(bws.recv(), timeout=2.0)
                    except (asyncio.TimeoutError, OSError, websockets.exceptions.WebSocketException):
                        pass
            except (OSError, websockets.exceptions.WebSocketException) as close_exc:
                cleanup_errors.append(f"best-effort Browser.close note: {close_exc}")

        # Unconditionally wait for / stop ONLY the owned browser process
        try:
            browser_proc.wait(timeout=6.0)
        except subprocess.TimeoutExpired:
            browser_proc.terminate()
            try:
                browser_proc.wait(timeout=5.0)
            except subprocess.TimeoutExpired:
                browser_proc.kill()
                browser_proc.wait(timeout=5.0)

        # Unconditionally verify profile lockfile, owned process, and debug port are released
        lock_released = False
        port_released = False
        owned_pids: list[str] = []
        for _ in range(30):
            lock_exists, owned_pids = check_profile_in_use(
                proc_name, profile_root, profile_marker, filter_port=cdp_port
            )
            port_open = is_port_open(cdp_port)
            if not lock_exists and not owned_pids and not port_open:
                lock_released = True
                port_released = True
                break
            await asyncio.sleep(0.2)

        if not lock_released or owned_pids or not port_released:
            cleanup_errors.append(
                f"Profile/port release check failed: lock_released={lock_released}, "
                f"owned_pids={owned_pids}, port_released={port_released}"
            )

        if clean_temp_profile and Path(profile_root).exists():
            shutil.rmtree(profile_root, ignore_errors=True)

        # Gracefully stop local backend process (Node or workerd)
        if server_proc is not None:
            if has_node_logs:
                try:
                    post_json(f"{app_url}/__e2e/shutdown", {}, timeout=3.0)
                    server_proc.wait(timeout=5.0)
                except Exception:
                    server_proc.terminate()
            else:
                # Kill wrangler dev process tree cleanly on Windows
                subprocess.run(
                    ["taskkill", "/PID", str(server_proc.pid), "/T", "/F"],
                    stdout=subprocess.DEVNULL,
                    stderr=subprocess.DEVNULL,
                    check=False,
                )
                try:
                    server_proc.wait(timeout=5.0)
                except subprocess.TimeoutExpired:
                    server_proc.kill()

    report["cleanup"] = {
        "profileLockReleased": not any("release check failed" in e for e in cleanup_errors),
        "notes": cleanup_errors,
    }

    if test_err is not None:
        if cleanup_errors:
            sys.stderr.write(f"Cleanup notes: {cleanup_errors}\n")
        raise test_err

    if not report["cleanup"]["profileLockReleased"]:
        raise RuntimeError(f"Browser cleanup failed: {cleanup_errors}")

    return report


def main() -> None:
    parser = argparse.ArgumentParser(description="PwdMngr Real Browser PWA E2E Suite")
    parser.add_argument("--browser", choices=["chrome", "edge"], default="chrome")
    parser.add_argument("--backend", choices=["node", "workerd"], default="node")
    parser.add_argument("--url", default=None, help="Explicit remote staging URL")
    parser.add_argument("--disable-extensions", action="store_true")
    args = parser.parse_args()
    result = asyncio.run(
        run_e2e(
            browser=args.browser,
            backend=args.backend,
            explicit_url=args.url,
            disable_extensions=args.disable_extensions,
        )
    )
    print(json.dumps({"ok": True, "report": result}, ensure_ascii=False, indent=2))


if __name__ == "__main__":
    main()
