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
import base64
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
SHOTS: Path | None = None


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
        "$ErrorActionPreference='Stop'; "
        f"Get-CimInstance Win32_Process -Filter \"name='{proc_name}'\" | "
        f"Where-Object {{ {ps_filter} }} | "
        "Select-Object -ExpandProperty ProcessId"
    )
    proc = subprocess.run(
        ["powershell", "-NoProfile", "-Command", ps_cmd],
        capture_output=True,
        text=True,
        check=True,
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
                "--var",
                "ALLOW_TEST_BOOTSTRAP:true",  # off in the staging config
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
        stdin=subprocess.DEVNULL,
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


async def check_icon_center(cdp: CdpSession, selector: str, row: str) -> None:
    # The hit target can be centered even when the visible ::before mask isn't.
    root = (await cdp.send("DOM.getDocument", {"depth": 0}))["root"]["nodeId"]

    async def node(css):
        result = await cdp.send("DOM.querySelector", {"nodeId": root, "selector": css})
        assert result["nodeId"], css
        return result["nodeId"]

    button = await node(selector)
    info = (await cdp.send("DOM.describeNode", {"nodeId": button, "depth": 1}))["node"]
    glyph = next(p for p in info["pseudoElements"] if p["pseudoType"] == "before")
    icon = (await cdp.send("DOM.getBoxModel", {"backendNodeId": glyph["backendNodeId"]}))["model"]["border"]
    hit = (await cdp.send("DOM.getBoxModel", {"nodeId": button}))["model"]["border"]
    field = (await cdp.send("DOM.getBoxModel", {"nodeId": await node(row)}))["model"]["border"]
    assert hit[2] - hit[0] >= 44 and hit[5] - hit[1] >= 44, selector
    assert icon[2] > icon[0] and icon[5] > icon[1], selector
    dx = (icon[0] + icon[2] - hit[0] - hit[2]) / 2
    dy = (icon[1] + icon[5] - hit[1] - hit[5]) / 2
    row_dy = (icon[1] + icon[5] - field[1] - field[5]) / 2
    assert max(abs(dx), abs(dy), abs(row_dy)) <= 0.5, (selector, dx, dy, row_dy)


async def check_access_layout(cdp):
    for width in (320, 390):
        await cdp.send('Emulation.setDeviceMetricsOverride', {'width': width, 'height': 820, 'deviceScaleFactor': 1, 'mobile': True})
        assert await cdp.eval_js("""document.documentElement.scrollWidth <= innerWidth &&
            [...document.querySelectorAll('.access-panel button, .family-panel button')].filter(visible).every(b => {
                const r = b.getBoundingClientRect(); return r.left >= 0 && r.right <= innerWidth+1 && r.height >= 44;
            })"""), f'layout overflow or undersized control at {width}'


SYNTHETIC_MASTER = 'SyntheticЁMaster#2026!'


async def check_disclosure(cdp: CdpSession) -> None:
    pt = await cdp.eval_js("""(() => {
        const box=document.querySelector('.workspace input[type=checkbox]');
        const label=box.closest('label'), text=label.querySelector('span');
        label.scrollIntoView({block:'center'});
        const r=box.getBoundingClientRect(), t=text.getBoundingClientRect();
        const x=r.left+r.width/2, y=r.top+r.height/2;
        return [x,y,Number(getComputedStyle(box).opacity),t.width,t.height,
            document.elementFromPoint(x,y)===box, !box.checked, t.right<=innerWidth+1, document.documentElement.scrollWidth<=innerWidth];
    })()""")
    assert pt[2] == 1 and pt[3] > 100 and pt[4] > 20 and all(pt[5:]), ('device consent hidden or obstructed', pt)
    for kind in ('mousePressed', 'mouseReleased'):
        await cdp.send('Input.dispatchMouseEvent', {'type':kind, 'x':pt[0], 'y':pt[1], 'button':'left', 'clickCount':1})
    assert await cdp.eval_js("document.querySelector('.workspace input[type=checkbox]').checked")


STATUS_CONTROL = "async action => (await fetch('/__e2e/status?action='+action,{method:'POST'})).json()"
STATUS_WAITING = f"({STATUS_CONTROL})('probe').then(r=>r.waiting)"


async def check_slow_unlock(cdp: CdpSession, unlock: Any, *, device: bool) -> None:
    # Do not fake navigator.onLine or use an arbitrary network delay. Prove a real
    # local row and search are usable before the loopback server is released.
    await cdp.eval_js(f"({STATUS_CONTROL})('hold')")
    try:
        if device:
            await cdp.eval_js("press('Unlock with device')")
        else:
            await unlock()
        await wait_until(cdp, 'status request held at server', STATUS_WAITING, timeout_sec=5)
        await wait_until(cdp, 'local row before status response', """navigator.onLine && testState.busy &&
            testState.mode==='Unlocked' && visible(document.querySelector('li.entry-row'))""", timeout_sec=2)
        await cdp.eval_js("fillField('input[placeholder*=Search]', 'zzz-no-match-999')")
        await wait_until(cdp, 'local search during stalled status', "!document.querySelector('li.entry-row')", timeout_sec=2)
        assert await cdp.eval_js(STATUS_WAITING)
        if device:
            await wait_until(cdp, 'slow sync indication while still online', """testState.busy && !testState.failed &&
                visible(document.querySelector('.sync-notice')) && document.querySelector('.sync-notice').textContent==='Synchronizing…'""", timeout_sec=4)
            await wait_until(cdp, 'status timeout without locking vault', """!testState.busy && testState.failed &&
                testState.mode==='Unlocked' && visible(document.querySelector('.sync-notice'))""", timeout_sec=14)
    finally:
        await cdp.eval_js(f"({STATUS_CONTROL})('release')")
    await wait_until(cdp, 'refresh keeps current query', """!testState.busy &&
        document.querySelector('input[placeholder*=Search]').value==='zzz-no-match-999' &&
        !document.querySelector('li.entry-row')""")
    await cdp.eval_js("fillField('input[placeholder*=Search]', '')")
    await wait_until(cdp, 'row remains available', "visible(document.querySelector('li.entry-row'))")


async def check_enrollment_preparation(cdp: CdpSession) -> None:
    # Fail the challenge before Chrome is asked for a passkey. Never echo an unknown worker code.
    for code, expected, message in (
        ('rng_failed', 'rng_failed', 'secure random'),
        ('device_auth_requires_unlocked', 'device_auth_requires_unlocked', 'Unlock the vault'),
        ('kdf_wasm_required', 'kdf_wasm_required', 'password verification'),
        ('device_auth_enroll_rejected', 'device_auth_enroll_rejected', 'start'),
        ('private-canary', 'device_auth_prepare_failed', 'prepare the passkey request'),
        (None, 'device_auth_prepare_failed', 'prepare the passkey request'),
    ):
        await cdp.eval_js(f"window.prepareFault = {json.dumps(code)}; "
                          "fillField('.workspace input[type=password]', 'fixture'); press('Enable device authentication')")
        await wait_until(cdp, 'preparation failure', "visible(document.querySelector('.enroll-error[open]'))")
        assert await cdp.eval_js(f"""(() => {{
            const dlg = document.querySelector('.enroll-error[open]');
            const trace = 'prepare → {expected}';
            const banner = document.querySelector('.operation-feedback').textContent;
            return dlg.querySelector('code').textContent === trace &&
                document.querySelector('.enroll-diagnostics code').textContent === trace &&
                banner.includes('{message}') && dlg.querySelector('p').textContent === banner &&
                !dlg.textContent.includes('private-canary') && !banner.includes('private-canary') &&
                !document.querySelector('.device-enrollment').disabled &&
                document.querySelector('.workspace').innerText.includes('Status: Off');
        }})()"""), f'wrong preparation message or trace for {expected}'
        await cdp.eval_js("document.querySelector('.enroll-error button').click()")


async def check_enrollment_feedback(cdp: CdpSession) -> None:
    # Inject only WebAuthn results. Wait for the worker cleanup reply, not the
    # transient provider error that used to be replaced by a generic cancellation.
    await cdp.eval_js("""window.enrollReplies = 0;
        window.testCreates = window.testGets = 0;
        navigator.credentials.create = async () => {
            testCreates++;
            return {rawId: new Uint8Array([19,22,23,27]).buffer,
                getClientExtensionResults: () => testCreates === 1 ? {prf:{enabled:false}} : {}};
        };
        navigator.credentials.get = async () => {
            testGets++;
            throw new DOMException('private-canary', 'NotAllowedError');
        }""")
    for attempt, code in enumerate(('prf_unsupported', 'os_check_not_allowed'), 1):
        await cdp.eval_js("fillField('.workspace input[type=password]', " + json.dumps(SYNTHETIC_MASTER) + "); press('Enable device authentication')")
        await wait_until(cdp, 'enrollment cleanup acknowledged', f'enrollReplies === {attempt}')
        assert await cdp.eval_js(f"""(() => {{
            const dlg = document.querySelector('.enroll-error[open]');
            return visible(dlg) && dlg.textContent.includes('{code}') &&
                !dlg.textContent.includes('private-canary') && !dlg.textContent.includes('ExYXGw==') &&
                !dlg.textContent.includes('vault locked') && document.querySelector('.workspace').innerText.includes('Status: Off') &&
                testCreates === {attempt} && testGets === {attempt - 1};
        }})()"""), 'specific enrollment failure must survive worker cleanup'
        await cdp.eval_js("document.querySelector('.enroll-error button').click()")
        assert await cdp.eval_js(f"document.querySelector('.enroll-diagnostics').textContent.includes('{code}')")
    await cdp.eval_js("""delete navigator.credentials.create; delete navigator.credentials.get;
        const create = navigator.credentials.create.bind(navigator.credentials);
        const get = navigator.credentials.get.bind(navigator.credentials);
        navigator.credentials.create = async o => {
            testCreates++;
            const key = await create(o);
            return {rawId:key.rawId, getClientExtensionResults:()=>({})};
        };
        navigator.credentials.get = o => { testGets++; return get(o); }""")


async def check_ios_quick_unlock(cdp: CdpSession, unlock: Any) -> None:
    # Chrome virtual authenticator emulating iPhone Safari tab and Home Screen. Not physical iOS proof.
    await cdp.eval_js("localStorage.setItem('pwdmngr:trial:v1:tab','legacy'); localStorage.setItem('pwdmngr:trial:v1:app','legacy')")
    hint = await cdp.send('Page.addScriptToEvaluateOnNewDocument', {'source': """
        Object.defineProperty(navigator,'userAgent',{value:'Mozilla/5.0 (iPhone; CPU iPhone OS 18_3 like Mac OS X) AppleWebKit/605.1.15 Mobile/15E148 Safari/604.1'});
        Object.defineProperty(navigator,'standalone',{value:false,configurable:true});
        window.deviceAuthCommands = 0;
        const postAuth = Worker.prototype.postMessage;
        Worker.prototype.postMessage = function(cmd,...args) {
            if (cmd?.type?.startsWith('device_auth_')) deviceAuthCommands++;
            return postAuth.call(this,cmd,...args);
        };
        window.realCreate = navigator.credentials.create.bind(navigator.credentials);
        window.enrollmentAttempts = 0;
        navigator.credentials.create = async options => {
            enrollmentAttempts++;
            if (options.publicKey.user.name === 'PwdMngr Test' || options.publicKey.authenticatorSelection.userVerification !== 'required')
                throw Error('Wrong enrollment policy');
            if (enrollmentAttempts === 1) throw new DOMException('cancel', 'NotAllowedError');
            return realCreate(options);
        };
    """})

    async def reopen(offline: bool) -> None:
        await cdp.eval_js('window.leavingIosPage = true')
        await cdp.send('Network.emulateNetworkConditions', {'offline':offline,'latency':0,
            'downloadThroughput':-1,'uploadThroughput':-1})
        await cdp.send('Page.reload', {'ignoreCache': False})
        await wait_until(cdp, 'fresh locked document', """!window.leavingIosPage &&
            window.testState?.mode==='Locked' && visible(document.querySelector('[name=master]'))""")
        assert await cdp.eval_js('navigator.onLine') == (not offline)

    # Browser tab: legacy diagnostic keys cleared on startup; direct quick unlock setup shown with no trial UI.
    await reopen(False)
    assert await cdp.eval_js("""!localStorage.getItem('pwdmngr:trial:v1:tab') &&
        !localStorage.getItem('pwdmngr:trial:v1:app') && !!localStorage.getItem('pwdmngr:v1:active-profile')""")
    await unlock()
    await wait_until(cdp, 'master unlock in iPhone browser tab', "window.testState?.mode==='Unlocked'")
    await cdp.eval_js("press('Profile'); press('Lock settings'); press('Quick unlock')")
    await wait_until(cdp, 'iPhone tab direct setup, no diagnostic trial', """visible(document.querySelector('.workspace input[type=password]')) &&
        !document.querySelector('.device-trial') && document.querySelector('.workspace').innerText.includes('Status: Off')""", timeout_sec=5)
    assert await cdp.eval_js("""deviceAuthCommands===0 && enrollmentAttempts===0 &&
        document.querySelector('.device-enrollment button').disabled &&
        document.documentElement.scrollWidth <= innerWidth""")
    await cdp.eval_js("fillField('.workspace input[type=password]', 'incorrect')")
    assert await cdp.eval_js("document.querySelector('.device-enrollment button').disabled")
    await check_disclosure(cdp)
    await cdp.eval_js("press('Enable device authentication')")
    await wait_until(cdp, 'wrong password rejected before device prompt', """document.querySelector('.operation-feedback').textContent.includes('Master password verification failed') && enrollmentAttempts===0""")
    assert await cdp.eval_js("visible(document.querySelector('.enroll-error[open]'))")
    await cdp.eval_js("document.querySelector('.enroll-error button').click()")
    async def enroll() -> None:
        await cdp.eval_js("fillField('.workspace input[type=password]', " + json.dumps(SYNTHETIC_MASTER) + "); press('Enable device authentication')")
    await enroll()
    await wait_until(cdp, 'cancel leaves enrollment off', """enrollmentAttempts===1 && document.querySelector('.workspace').innerText.includes('Status: Off') &&
        document.querySelector('.operation-feedback').textContent.includes('cancelled')""")
    assert await cdp.eval_js("document.querySelector('.enroll-error[open]').textContent.includes('os_check_not_allowed')")
    await cdp.eval_js("document.querySelector('.enroll-error button').click()")
    await enroll()
    await wait_until(cdp, 'iPhone tab enrolled', "enrollmentAttempts===2 && document.querySelector('.workspace').innerText.includes('Status: Enabled on this device (iPhone)')")
    await reopen(True)
    await wait_until(cdp, 'offline unlock option', "visible(document.querySelector('.auth-actions [data-icon=device]'))")
    assert await cdp.eval_js("!navigator.onLine && visible(document.querySelector('[name=master]')) && !document.querySelector('[name=master]').value")
    await cdp.eval_js("press('Unlock with device')")
    await wait_until(cdp, 'iPhone offline WebAuthn unlock', "testState.mode==='Unlocked' && !navigator.onLine && deviceAuthCommands>=2")
    await cdp.eval_js("press('Profile'); press('Lock settings'); press('Quick unlock'); press('Disable device authentication')")
    await wait_until(cdp, 'iPhone disabled', "document.querySelector('.workspace').innerText.includes('Status: Off')")

    # Home Screen mode also offers direct enrollment without trial UI.
    home = await cdp.send('Page.addScriptToEvaluateOnNewDocument', {'source': "Object.defineProperty(navigator,'standalone',{value:true});"})
    await reopen(False)
    await unlock()
    await wait_until(cdp, 'master unlock in Home Screen app', "window.testState?.mode==='Unlocked'")
    await cdp.eval_js("press('Profile'); press('Lock settings'); press('Quick unlock')")
    await wait_until(cdp, 'iPhone Home Screen direct setup', """visible(document.querySelector('.workspace input[type=password]')) &&
        !document.querySelector('.device-trial') && document.querySelector('.workspace').innerText.includes('Status: Off')""", timeout_sec=5)
    for script in (home, hint):
        await cdp.send('Page.removeScriptToEvaluateOnNewDocument', {'identifier': script['identifier']})
    await reopen(False)


async def check_card_camera(cdp: CdpSession) -> None:
    # A portrait feed with the synthetic card centred in it. Never open a real camera.
    await cdp.eval_js("""(() => {
        const canvas = document.createElement('canvas');
        canvas.width = 640; canvas.height = 960;
        const ctx = canvas.getContext('2d');
        const draw = () => ctx.drawImage(window.syntheticCard, 0, 278);
        draw();
        const camera = window.testCamera = { scans: [], streams: [], clock: setInterval(draw, 50) };
        const post = Worker.prototype.postMessage;
        camera.restore = () => {
            clearInterval(camera.clock);
            camera.streams.forEach(s => s.getTracks().forEach(t => t.stop()));
            Worker.prototype.postMessage = post;
            delete navigator.mediaDevices.getUserMedia;
            delete window.testCamera;
        };
        Worker.prototype.postMessage = function(cmd, ...args) {
            if (cmd.type === 'card_ocr_scan') camera.scans.push([cmd.sideHint,cmd.width,cmd.height]);
            return post.call(this, cmd, ...args);
        };
        Object.defineProperty(navigator.mediaDevices, 'getUserMedia', {configurable:true, value:async opts => {
            camera.videoOnly = opts.audio === false && opts.video.facingMode === 'environment';
            if (camera.deny) throw new DOMException('private canary', 'NotAllowedError');
            const stream = canvas.captureStream(20);
            camera.streams.push(stream);
            if (camera.hold) await new Promise(resolve => camera.release = resolve);
            return stream;
        }});
        document.querySelector('.card-scan select').value = 'back';
        press('Scan with camera');
    })()""")
    ready = """(() => {
        const v = document.querySelector('dialog[open] video');
        return visible(v) && v.srcObject === testCamera.streams.at(-1) && v.videoWidth === 640 &&
            v.videoHeight === 960 && v.readyState >= 2 && !v.paused && v.playsInline && v.muted &&
            !!document.querySelector('dialog[open] button.primary:enabled');
    })()"""
    stopped = "!document.querySelector('video') && testCamera.streams.every(s => !s.active)"
    cancel = "document.querySelector('dialog[open] button:not(.primary)').click()"
    try:
        await wait_until(cdp, 'synthetic camera requested', 'testCamera.streams.length === 1')
        await wait_until(cdp, 'preview or premature scan', f'testCamera.scans.length || {ready}')
        assert await cdp.eval_js(ready), 'Camera opened but no live inline preview before OCR'
        assert await cdp.eval_js("""(() => {
            const video = document.querySelector('dialog[open] video');
            const r = video.getBoundingClientRect();
            return testCamera.videoOnly && !testCamera.scans.length && r.width >= 240 && r.height >= 140 &&
                r.left >= 0 && r.right <= innerWidth && r.top >= 0 && r.bottom <= innerHeight &&
                document.elementFromPoint(r.left+r.width/2,r.top+r.height/2) === video;
        })()"""), 'Live camera must be visible and wait for explicit capture'
        await cdp.eval_js(cancel)
        assert await cdp.eval_js(stopped + ' && !testCamera.scans.length')
        await cdp.eval_js("testCamera.hold = true; press('Scan with camera')")
        await wait_until(cdp, 'pending camera permission', '!!testCamera.release')
        await cdp.eval_js(cancel + "; testCamera.hold = false; press('Scan with camera')")
        await wait_until(cdp, 'replacement preview', ready)
        await cdp.eval_js('testCamera.release()')
        await wait_until(cdp, 'late stream stopped without cancelling new stream',
                         f'!testCamera.streams[1].active && !testCamera.scans.length && {ready}')
        await cdp.eval_js("window.dispatchEvent(new Event('pagehide'))")
        assert await cdp.eval_js(stopped + ' && !testCamera.scans.length')
        await cdp.eval_js("press('Scan with camera')")
        await wait_until(cdp, 'preview before app switch', ready)
        await cdp.eval_js("""Object.defineProperty(document, 'visibilityState', {configurable:true, value:'hidden'});
            document.dispatchEvent(new Event('visibilitychange'))""")
        assert await cdp.eval_js(stopped + ' && !testCamera.scans.length')
        await cdp.eval_js("delete document.visibilityState; document.dispatchEvent(new Event('visibilitychange'))")
        await wait_until(cdp, 'editor restored without reopening camera',
                         stopped + " && document.querySelector('.privacy-curtain').hidden && visible(document.querySelector('.card-scan select'))")
        await cdp.eval_js("testCamera.deny = true; press('Scan with camera')")
        await wait_until(cdp, 'camera unavailable with manual fallback',
                         "visible(document.querySelector('dialog[open] [role=alert]')) && !document.body.innerText.includes('private canary')")
        await cdp.eval_js(cancel + "; testCamera.deny = false; press('Scan with camera')")
        await wait_until(cdp, 'live preview after retry', ready)
        await cdp.eval_js("document.querySelector('dialog[open] button.primary').click()")
        await wait_until(cdp, 'one capture matching the visible crop, then release camera',
                         stopped + " && JSON.stringify(testCamera.scans) === '[[\"back\",640,404]]'")
        await wait_until(cdp, 'camera image produces masked offline suggestion',
                         "document.querySelector('.ocr-suggestion-banner').innerText.includes('0366')")
        await cdp.eval_js("press('Discard suggestions'); document.querySelector('.card-scan select').value = 'front'")
    finally:
        await cdp.eval_js('testCamera.restore()')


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

            # Real app, fake clipboard and no filesystem downloads. Only observe nonsecret worker counters.
            await cdp.send("Browser.setDownloadBehavior", {"behavior": "deny"})
            await cdp.send("Emulation.setDeviceMetricsOverride", {"width": 390, "height": 820, "deviceScaleFactor": 1, "mobile": True})
            await cdp.send("Page.addScriptToEvaluateOnNewDocument", {"source": """
                window.testErrors = 0;
                window.nextFixtureValue = () => 'Ё9!' + location.origin.repeat(2);
                window.addEventListener('error', () => testErrors++);
                window.addEventListener('unhandledrejection', () => testErrors++);
                window.Worker = class extends Worker {
                    // UI fault injection only. The runtime tests exercise actual store rejection separately.
                    postMessage(cmd, ...rest) {
                        if (cmd.type === 'device_auth_start_enroll' && 'prepareFault' in window) {
                            const data = {type:'device_auth_enroll_challenge', requestId:cmd.requestId,
                                ok:false, code:window.prepareFault ?? undefined};
                            delete window.prepareFault;
                            queueMicrotask(() => this.dispatchEvent(new MessageEvent('message', {data})));
                            return;
                        }
                        if (window.holdExport && cmd.type === 'export_backup_plaintext') {
                            window.holdExport = false;
                            const panelId = cmd.panelId;
                            window.releaseExport = () => this.dispatchEvent(new MessageEvent('message', {
                                data:{type:'backup_exported', panelId, ok:false, code:'fresh_auth_failed'}
                            }));
                            return;
                        }
                        if (window.failOnce && cmd.type === window.failOnce) {
                            window.failOnce = null;
                            const data = ['delete_entry', 'set_favorite'].includes(cmd.type)
                                ? {type:'mutation_result', requestId:cmd.requestId, ok:false, code:'local_storage_error'}
                                : cmd.type === 'save_draft'
                                ? {type:'draft_saved', requestId:cmd.requestId, error:'draft_storage_error'}
                                : {type:'save_result', requestId:cmd.requestId, ok:false,
                                    decision:{kind:'Rejected',code:'local_storage_error'}};
                            queueMicrotask(() => this.dispatchEvent(new MessageEvent('message',{data})));
                            return;
                        }
                        super.postMessage(cmd, ...rest);
                    }
                    constructor(...args) {
                        super(...args);
                        this.addEventListener('message', ({data}) => {
                            if (data.type === 'draft_saved' && !data.error) window.savedDraft = true;
                            if (data.type === 'device_auth_enroll_result') window.enrollReplies = (window.enrollReplies || 0) + 1;
                            if (window.observeFirstLoad && data.type === 'state' && data.unlocked) {
                                if (data.items?.length !== 2) window.earlyVault = true;
                                window.observeFirstLoad = false;
                            }
                            if (data.type === 'error' && data.code === 'fresh_auth_failed') window.fixtureRefused = true;
                            if (data.type === 'access_result' && data.result.ok) {
                                if (data.result.kind === 'members') window.memberListLoaded = true;
                                if (data.result.kind === 'invites') window.inviteListLoaded = true;
                            }
                            if (data.type !== 'state') return;
                            window.testState = {mode:data.state.mode, seq:data.state.lastSeq, background:data.lockPolicy?.backgroundTimeoutMs,
                                busy:data.state.activeSyncOpId!=null, failed:data.sync.failed,
                                drafts:data.draftStatuses?.length ?? window.testState?.drafts,
                                pending:data.state.outboxCount, timed:data.kdfMs !== undefined || window.testState?.timed};
                        });
                    }
                };
                window.testWrites = 0;
                Object.defineProperty(navigator, 'clipboard', {configurable:true, value:{writeText: () => {
                    testWrites++;
                    return new Promise((ok,fail) => { window.completeWrite = ok; window.refuseWrite = fail; });
                }}});
                window.visible = el => !!el?.getClientRects().length;
                window.press = (caption) => {
                    const b = [...document.querySelectorAll('button')].find(x => visible(x) && !x.disabled && (x.ariaLabel || x.textContent.trim()).startsWith(caption));
                    if (!b) throw new Error('Action not available: ' + caption);
                    b.click();
                };
                window.fillField = (selector, value) => {
                    const el = document.querySelector(selector);
                    if (!visible(el) || el.disabled) throw new Error('Field not available');
                    el.value = value;
                    el.dispatchEvent(new Event('input',{bubbles:true}));
                };
            """})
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

            # Never reset an existing profile. This test needs a fresh test origin.
            assert await cdp.eval_js("!localStorage.getItem('pwdmngr:v1:active-profile')"), "Use a fresh test origin"
            start = await cdp.eval_js("""(() => {
                const visible = el => el.getClientRects().length > 0;
                return {
                    actions: [...document.querySelectorAll('button')].filter(visible).map(b => (b.querySelector('.choice-title') || b).textContent.trim()),
                    passwordShown: [...document.querySelectorAll('input[type=password]')].some(visible),
                    inviteShown: [...document.querySelectorAll('input[name=invite]')].some(visible),
                };
            })()""")
            assert not start['passwordShown'] and not start['inviteShown'], start
            assert any(t in ('Войти', 'Sign in') for t in start['actions']), start
            assert any('приглашение' in t.lower() or 'invit' in t.lower() for t in start['actions']), start

            await wait_until(cdp, "test capability enabled", "visible(document.querySelector('[data-action=test-bootstrap]'))")
            assert await cdp.eval_js("!document.querySelector('input[name=master]').value")

            # Board B: verify the rendered composition, not just the two routes.
            await cdp.eval_js("""(() => {
                const lang = document.querySelector('.pref-bar select');
                lang.value = 'ru'; lang.dispatchEvent(new Event('change'));
            })()""")
            for width in (320, 390):
                await cdp.send('Emulation.setDeviceMetricsOverride', {
                    'width': width, 'height': 820, 'deviceScaleFactor': 1, 'mobile': True,
                })
                assert await cdp.eval_js("""(async () => {
                    await document.fonts.ready;
                    const box = q => document.querySelector(q).getBoundingClientRect();
                    const hero = box('.key-art'), title = box('.auth-screens h2');
                    const a = box('.auth-primary'), b = box('.auth-secondary');
                    const brand = box('.shell-bar h1'), theme = box('.shell-header .pref-field select');
                    const fonts = await document.fonts.load('700 33px Onest', 'Личное хранилище');
                    return fonts.length > 0 && fonts.every(f => f.status === 'loaded') &&
                        document.documentElement.scrollWidth <= innerWidth && brand.right <= theme.left &&
                        hero.bottom < title.top && title.bottom < a.top && a.bottom < b.top &&
                        document.querySelectorAll('.choice-caption').length === 2 &&
                        getComputedStyle(document.querySelector('.key-art')).backgroundImage !== 'none' &&
                        (innerWidth !== 390 || (Math.abs(hero.x-24)<1 && Math.abs(hero.y-108)<2 &&
                        Math.abs(hero.width-342)<1 && Math.abs(hero.height-166)<1 && Math.abs(title.y-310)<2 &&
                        Math.abs(a.y-466)<4 && a.height===90 && b.height===90 && Math.abs(b.y-570)<4));
                })()"""), f'First-run composition at {width}'
            report['firstRunGeometry'] = True

            # 5. Pre-unlock offline EN/RU i18n & Light/Dark theme switching (ends in English for deterministic assertions)
            i18n_theme = await cdp.eval_js(
                """(() => {
                    const selects = [...document.querySelectorAll('.pref-bar select')];
                    const langSel = selects[0];
                    const themeSel = selects[1];
                    langSel.value = 'ru';
                    langSel.dispatchEvent(new Event('change'));
                    const ruLang = document.documentElement.lang;
                    const ruTitle = document.querySelector('h1').textContent;
                    const ruSummary = document.querySelector('.auth-choices button .choice-title').textContent;
                    const ruStatus = document.querySelector('.auth-choices button:last-child .choice-title').textContent;

                    themeSel.value = 'dark';
                    themeSel.dispatchEvent(new Event('change'));
                    const darkBackground = getComputedStyle(document.body).backgroundColor;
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
                        darkTheme, darkBackground,
                        enLang: document.documentElement.lang,
                        lightTheme: document.documentElement.dataset.theme,
                    };
                })()"""
            )
            assert i18n_theme["ruLang"] == "ru", i18n_theme
            assert i18n_theme["ruSummary"] == "Войти", i18n_theme
            assert i18n_theme["ruStatus"] == "У меня есть приглашение", i18n_theme
            assert i18n_theme["darkBackground"] == "rgb(24, 26, 29)", i18n_theme
            assert i18n_theme["enLang"] == "en", i18n_theme
            assert i18n_theme["darkTheme"] == "dark", i18n_theme
            assert i18n_theme["lightTheme"] == "light", i18n_theme
            report["i18nAndTheme"] = i18n_theme

            # A11: A failed sign-in must not hold the tab lock or expose any local entries.
            assert await cdp.eval_js("""(() => {
                if (visible(document.querySelector('.vault-shell')) || document.documentElement.scrollWidth > 390) return false;
                if ([...document.querySelectorAll('[hidden]')].some(x => getComputedStyle(x).display !== 'none')) return false;
                press('I have an invitation');
                if (!visible(document.querySelector('[name=invite]')) || visible(document.querySelector('[name=master]')) || ![...document.querySelectorAll('button')].some(b=>visible(b) && b.textContent==='Check invitation' && b.disabled)) return false;
                press('Back'); press('Sign in');
                const submit = document.querySelector('.auth-actions button');
                if (visible(document.querySelector('[name=invite]')) || !submit.disabled) return false;
                fillField('[name=username]', 'nonexistent-e2e-user');
                if (!submit.disabled) return false;
                fillField('[name=master]', crypto.randomUUID());
                return !submit.disabled && visible(submit);
            })()""")
            for attempt in range(2):
                await cdp.eval_js("press('Sign in')")
                err = await wait_until(cdp, f"failed sign-in {attempt + 1}", "document.querySelector('.operation-feedback').textContent")
                assert err == "Account not found.", "unexpected failed sign-in result"
            await cdp.eval_js("press('Back')")
            assert await cdp.eval_js("!document.querySelector('[name=master]').value")
            report["failedLoginRetry"] = True

            # 6. Service Worker registration & full offline precache verification (WASM + workers + icons)
            sw_info = await wait_until(
                cdp,
                "Service Worker active and controlling page with full WASM precache",
                """(async () => {
                    if (!('serviceWorker' in navigator)) return null;
                    const reg = await navigator.serviceWorker.getRegistration();
                    if (!reg || !reg.active || !navigator.serviceWorker.controller) return null;
                    const build = document.querySelector('meta[name="pwdmngr-build"]').content;
                    const cacheName = `pwdmngr-v2-${build}`;
                    if (!(await caches.has(cacheName))) return null;
                    const cache = await caches.open(cacheName);
                    const keys = (await cache.keys()).map(r => new URL(r.url).pathname);
                    const hasCore = keys.some(k => k.includes('ClientCore-'));
                    const hasKdf = keys.some(k => k.includes('ak0_wasm_kdf-'));
                    const hasOcr = keys.some(k => k.includes('ocrWorker-'));
                    const fontsCached = ['cyrillic','latin'].every(script =>
                        keys.some(k => k.includes('onest-' + script + '-') && k.endsWith('.woff2')));
                    if (!hasCore || !hasKdf || !hasOcr || !fontsCached) return null;
                    const shell = await cache.match('/');
                    return { scriptURL: reg.active.scriptURL, cacheName, cachedCount: keys.length,
                        directRoot: shell?.status === 200 && !shell.redirected && !keys.includes('/index.html') };
                })()""",
                timeout_sec=15.0,
            )
            assert sw_info["directRoot"], 'Expected a direct root document with no cached /index.html redirect'
            report["serviceWorker"] = sw_info

            # 7. Bootstrap synthetic account & verify Worker + ClientCore.wasm initialize to Mode: Locked
            await cdp.eval_js("press('Bootstrap Synthetic Account')")
            await wait_until(cdp, "Locked after bootstrap", "window.testState?.mode === 'Locked' && visible(document.querySelector('[name=master]'))")
            assert await cdp.eval_js("""!visible(document.querySelector('.vault-shell')) &&
                !visible(document.querySelector('.profile-menu')) &&
                !document.querySelector('[name=master]').value &&
                [...document.querySelectorAll('.auth-actions button')].filter(visible).every(b => b.textContent === 'Unlock' && b.disabled)""")
            report["bootstrapStatus"] = "Locked"
            created_account_id = await cdp.eval_js(
                "(() => { try { return JSON.parse(localStorage.getItem('pwdmngr:v1:active-profile') || '{}').accountId || null; } catch { return null; } })()"
            )

            # 8. Unlock via real Web Worker + disposable ak0_wasm_kdf.wasm + navigator.locks + IndexedDB
            async def unlock_synthetic() -> None:
                await cdp.eval_js("fillField('[name=master]', " + json.dumps(SYNTHETIC_MASTER) + "); press('Unlock')")
            if has_node_logs and browser == 'chrome':
                await check_ios_quick_unlock(cdp, unlock_synthetic)
                report['simulatedIosQuickUnlock'] = True
            await unlock_synthetic()
            await wait_until(cdp, "Unlocked and hydrated with KDF timing", """window.testState?.mode === 'Unlocked' && testState.timed &&
                visible(document.querySelector('.sticky-actions button.primary'))""")
            assert await cdp.eval_js("""!document.querySelector('input[name=master]').value &&
                !visible(document.querySelector('.sync-notice')) && !visible(document.querySelector('.vault-tabs')) &&
                ![...document.querySelectorAll('[hidden]')].some(el => getComputedStyle(el).display !== 'none') &&
                document.documentElement.scrollWidth <= 390 &&
                ![...document.querySelectorAll('button')].some(b => visible(b) && b.textContent.startsWith('Sign out'))""")
            report["unlockStatus"] = "Unlocked"
            # A Russian word can wrap in the middle even when the document fits the viewport.
            await cdp.eval_js("press('Profile')")
            assert await cdp.eval_js("""![...document.querySelectorAll('.profile-menu button')].some(b => visible(b) && b.textContent.startsWith('Family'))"""), 'ordinary member profile'
            report["memberProfile"] = True
            back_padding = await cdp.eval_js("""(() => {
                const back = document.querySelector('.shell-bar [data-icon=back]');
                const style = getComputedStyle(back);
                return visible(back) && back.textContent.trim() === 'Vault' && back.offsetHeight >= 44 &&
                    parseFloat(style.paddingLeft) >= 8 && style.paddingRight === style.paddingLeft &&
                    back.getBoundingClientRect().left >= 0 && back.scrollWidth <= back.clientWidth;
            })()""")
            # B26/B27: system language describes the device, not the current manual choice.
            assert await cdp.eval_js("visible(document.querySelector('.profile-menu .about-app'))"), 'About screen is missing'
            await cdp.eval_js("press('About')")
            await wait_until(cdp, 'running version', "visible(document.querySelector('.workspace button')) && document.querySelector('.workspace').innerText.includes('PwdMngr')")
            install_check = await cdp.eval_js("""(async () => {
                let promptCalls = 0;
                const ev = new Event('beforeinstallprompt', { cancelable: true });
                ev.prompt = async () => { promptCalls += 1; };
                ev.userChoice = Promise.resolve({ outcome: 'dismissed' });
                window.dispatchEvent(ev);
                const btn = document.querySelector('.about-install');
                const shown = !!btn && !btn.hidden && visible(btn);
                if (btn) btn.click();
                await new Promise(r => setTimeout(r, 20));
                const hiddenAfter = !!btn && btn.hidden && !visible(btn);
                return { prevented: ev.defaultPrevented, shown, promptCalls, hiddenAfter };
            })()""")
            assert install_check == {"prevented": True, "shown": True, "promptCalls": 1, "hiddenAfter": True}, f"Bad install UI check: {install_check}"
            report["aboutInstallPrompt"] = install_check
            await cdp.eval_js("document.querySelector('.workspace button').click()")
            await wait_until(cdp, 'back from about', "visible(document.querySelector('.profile-menu'))")
            await cdp.eval_js("press('Language and theme')")
            assert await cdp.eval_js("""(() => {
                const [language, theme] = document.querySelectorAll('.pref-bar select');
                const choose = (field, value) => { field.value = value; field.dispatchEvent(new Event('change')); };
                const system = navigator.language.toLowerCase().startsWith('ru') ? 'ru' : 'en';
                choose(language, system === 'ru' ? 'en' : 'ru');
                const correctSystem = language.options[0].textContent.includes(system === 'ru' ? 'Русский' : 'English');
                choose(language, 'en');
                const write = Storage.prototype.setItem;
                Storage.prototype.setItem = function(key, value) {
                    if (key === 'pwdmngr:v1:theme') throw new DOMException('full', 'QuotaExceededError');
                    return write.call(this, key, value);
                };
                try { choose(theme, 'dark'); } finally { Storage.prototype.setItem = write; }
                const warned = visible(document.querySelector('.preference-warning')) && document.documentElement.dataset.theme === 'dark';
                choose(theme, 'system');
                return correctSystem && warned && !visible(document.querySelector('.preference-warning')) && testErrors === 0;
            })()"""), 'system language and preference write feedback'
            report["preferenceRecovery"] = True
            await cdp.eval_js("""
                window.setTestLocale = locale => {
                    const selector = document.querySelector('.pref-bar select');
                    selector.value = locale;
                    selector.dispatchEvent(new Event('change'));
                };
                setTestLocale('ru'); press('Назад'); press('Назад');
            """)
            for width in (390, 320):
                await cdp.send('Emulation.setDeviceMetricsOverride', {
                    'width': width, 'height': 820, 'deviceScaleFactor': 1, 'mobile': True,
                })
                layout = await cdp.eval_js("""(async () => {
                    await document.fonts.ready;
                    await new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve)));
                    const h = document.querySelector('.shell-bar h1');
                    const rect = h.getBoundingClientRect();
                    const controls = [...document.querySelectorAll('.shell-bar button')].filter(visible);
                    return {
                        title: h.textContent,
                        rows: Math.round(rect.height / parseFloat(getComputedStyle(h).lineHeight)),
                        fits: h.scrollWidth <= h.clientWidth && document.documentElement.scrollWidth <= innerWidth,
                        names: controls.map(b => b.ariaLabel || b.textContent.trim()),
                        targets: controls.every(b => b.offsetHeight >= 44 && b.offsetWidth >= 44),
                        centered: Math.abs(rect.left + rect.width / 2 - innerWidth / 2) <= 1,
                    };
                })()""")
                assert layout == {'title': 'Хранилище', 'rows': 1, 'fits': True,
                                  'names': ['Профиль', 'Заблокировать'], 'targets': True, 'centered': True}, (width, layout)
            await cdp.send('Emulation.setDeviceMetricsOverride', {
                'width': 390, 'height': 820, 'deviceScaleFactor': 1, 'mobile': True,
            })
            await cdp.eval_js("press('Профиль'); press('Язык и тема'); setTestLocale('en'); press('Back'); press('Back')")
            report['mobileHeader'] = True
            await cdp.eval_js("press('Profile'); press('Account'); press('Sign out on this device')")
            await wait_until(cdp, "Even clean sign-out asks once", "document.querySelectorAll('dialog[open]').length === 1")
            await cdp.eval_js("document.querySelector('dialog[open] button:not(.danger)').click(); press('Back'); press('Back')")
            # 9. New login via the type picker and offline password generator
            await cdp.eval_js("press('Add entry'); press('Website login')")
            await wait_until(
                cdp,
                "Entry editor rendered",
                "(() => !!document.querySelector('.form-grid > input[required]'))()",
            )
            assert await cdp.eval_js(
                "!document.querySelector('.entry-editor input[type=password]') && document.querySelector('.form-grid input[data-secret=true]')?.type === 'text'"
            ), "Secret editor fields must stay unmasked in edit mode"
            assert await cdp.eval_js(
                """(() => {
                    const fields = [
                        document.querySelector('.form-grid > input[required]'),
                        document.querySelector('.form-grid input[data-secret=true]'),
                    ];
                    return fields.every(f => {
                        if (!f || getComputedStyle(f).userSelect === 'none') return false;
                        return ['copy', 'cut'].every(type =>
                            f.dispatchEvent(new ClipboardEvent(type, { bubbles: true, cancelable: true }))
                        );
                    });
                })()"""
            ), "Editor fields must allow copy and cut events"
            await cdp.eval_js("window.failOnce='save_draft'; fillField('.form-grid > input[required]', 'Draft test')")
            await wait_until(cdp, "latest edits only in form", "document.querySelector('.operation-feedback').textContent.includes('Draft not updated')")
            assert await cdp.eval_js("document.querySelector('.form-grid > input[required]').value === 'Draft test' && !window.savedDraft")
            await cdp.eval_js("press('Retry saving draft')")
            await wait_until(cdp, "draft retry reached storage", "window.savedDraft === true")
            await cdp.eval_js(
                """(() => {
                    const titleInp = document.querySelector('.form-grid > input[required]');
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
            await check_icon_center(cdp, ".gen-preview [data-icon=eye]", ".gen-preview")
            await check_icon_center(cdp, ".gen-preview [data-icon=sync]", ".gen-preview")
            report["passwordIconCenters"] = True
            canary_pw = await wait_until(
                cdp,
                "Password generator dialog produced candidate",
                """(() => {
                    const dlg = document.querySelector('dialog[open]');
                    if (!dlg || dlg.querySelector('.primary').disabled || dlg.querySelector('.primary').hidden) return '';
                    if (dlg.querySelector('[data-icon=eye]')) dlg.querySelector('[data-icon=eye]').click();
                    const code = dlg.querySelector('.gen-candidate')?.textContent?.trim() || '';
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
                    const pwInp = document.querySelector('.form-grid input[data-secret="true"]');
                    return !document.querySelector('dialog[open]') && pwInp && pwInp.type === 'text' && pwInp.value === {json.dumps(canary_pw)};
                }})()""",
            )
            await cdp.eval_js("window.failOnce='save_draft_entry'; press('Save')")
            await wait_until(cdp, "entry rejected, draft confirmed", "document.querySelector('.operation-feedback').textContent.includes('Your draft is saved')")
            assert await cdp.eval_js(f"""document.querySelector('.form-grid input[data-secret=true]').value === {json.dumps(canary_pw)} &&
                !document.querySelector('.entry-row') && testState.pending === 0 && testState.seq === 0 &&
                [...document.querySelectorAll('button')].some(b => visible(b) && b.textContent === 'Retry saving' && !b.disabled)""")
            await cdp.eval_js("press('Retry saving')")
            report["editorFailureRecovery"] = True
            synced_status = await wait_until(
                cdp,
                "Entry saved and synced to Worker (Seq: 1, Outbox: 0)",
                """(() => {
                    const rows = document.querySelectorAll('ul.list li.entry-row').length;
                    return rows === 1 && testState.pending === 0 && testState.seq >= 1 && !visible(document.querySelector('.sync-notice'));
                })()""",
            )
            report["syncedStatus"] = synced_status
            if has_node_logs:
                await cdp.eval_js("press('Lock')")
                await wait_until(cdp, 'lock before slow unlock', "testState.mode==='Locked' && visible(document.querySelector('[name=master]'))")
                await check_slow_unlock(cdp, unlock_synthetic, device=False)
                report['localBeforeStatusMaster'] = True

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
            for icon in ("eye", "copy"):
                await check_icon_center(cdp, f".detail-tools [data-icon={icon}]", f".detail-tools:has([data-icon={icon}])")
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

            # B27: hold a synthetic clipboard write, reject, retry, and leave the card.
            assert await cdp.eval_js("""(() => {
                const row = [...document.querySelectorAll('.detail-row')].find(r => r.querySelector('.detail-label').textContent === 'Password');
                window.copyTest = [...row.querySelectorAll('button')].find(b => b.textContent === 'Copy');
                window.beforeCopyY = row.getBoundingClientRect().top;
                copyTest.click();
                return testWrites === 1;
            })()""")
            detail_checks = await cdp.eval_js("""(() => {
                const toast = document.querySelector('.copy-toast');
                const star = document.querySelector('.entry-detail button[aria-pressed=false]');
                return {toast: !!toast && toast.textContent === 'Copying…' && getComputedStyle(toast).position === 'fixed' &&
                    copyTest.closest('.detail-row').getBoundingClientRect().top === beforeCopyY,
                    favorite: !!star && visible(star) && star.offsetWidth >= 44 && star.offsetHeight >= 44 &&
                        star.ariaLabel === 'Favorite' && document.documentElement.scrollWidth <= innerWidth};
            })()""")
            detail_checks['vaultBackPadding'] = back_padding
            assert all(detail_checks.values()), detail_checks
            report['vaultBackPadding'] = True
            await cdp.eval_js("refuseWrite()")
            await wait_until(cdp, "clipboard rejection", "document.querySelector('.operation-feedback').textContent.includes('Could not copy')")
            await cdp.eval_js("press('Retry'); completeWrite()")
            await wait_until(cdp, "confirmed copy hint", """document.querySelector('.copy-toast')?.textContent.includes('Password copied') &&
                document.querySelector('.copy-toast').textContent.includes('After pasting') &&
                !document.querySelector('.operation-feedback').textContent &&
                copyTest.closest('.detail-row').getBoundingClientRect().top === beforeCopyY""")
            assert await cdp.eval_js("testWrites === 2 && document.querySelector('.detail-row .detail-val') !== null && copyTest.closest('.detail-row').querySelector('.detail-val').textContent === '••••••••••••'")
            # History appears only after a different saved password, never after typing alone.
            assert await cdp.eval_js("!document.querySelector('.password-history-open')")
            await cdp.eval_js("press('Edit')")
            await wait_until(cdp, "edit login", "visible(document.querySelector('.form-grid input[data-secret=true]'))")
            await cdp.eval_js("fillField('.form-grid input[data-secret=true]', crypto.randomUUID()); press('Save')")
            await wait_until(cdp, "replacement committed", "!document.querySelector('.form-grid') && testState.seq >= 2 && !testState.pending")
            await cdp.eval_js("document.querySelector('li.entry-row button').click()")
            await wait_until(cdp, "password history button", "visible(document.querySelector('.password-history-open'))")
            await cdp.eval_js("press('Password history')")
            assert await cdp.eval_js(f"""(() => {{
                const panel = document.querySelector('.password-history-panel');
                const old = {json.dumps(canary_pw)};
                if (!visible(panel) || !panel.querySelector('time').textContent || panel.textContent.includes(old)) return false;
                panel.querySelector('button').click();
                if (!panel.textContent.includes(old)) return false;
                const val = panel.querySelector('.password-history-value');
                if (!val || getComputedStyle(val).userSelect === 'none') return false;
                if (!['copy', 'cut'].every(type => val.dispatchEvent(new ClipboardEvent(type, {{ bubbles: true, cancelable: true }})))) return false;
                press('Password history');
                return !visible(panel) && !panel.textContent.includes(old) && testWrites === 2;
            }})()""")
            report["passwordHistory"] = True
            await cdp.eval_js("document.querySelector('.entry-detail [data-icon=copy]').click(); completeWrite()")
            await wait_until(cdp, 'small copy toast', """(() => {
                const t = document.querySelector('.copy-toast');
                return visible(t) && t.textContent.startsWith('Copied ') && t.offsetWidth < innerWidth - 48 &&
                    t.offsetHeight < 60 && !document.querySelector('.operation-feedback').textContent && testWrites === 3;
            })()""")
            await wait_until(cdp, 'copy toast auto-dismissed', "!document.querySelector('.copy-toast').textContent", timeout_sec=4)
            report['smallCopyToast'] = True
            if has_node_logs:
                await cdp.eval_js("window.failOnce='set_favorite'; document.querySelector('.entry-detail [aria-pressed=false]').click()")
                await wait_until(cdp, 'favorite failure retains entry', """document.querySelector('.operation-feedback').dataset.error === 'true' &&
                    document.querySelector('.entry-detail .entry-favorite').ariaPressed === 'false' && !document.querySelector('.workspace').inert""")
                await cdp.eval_js("document.querySelector('.entry-favorite').click()")
                await wait_until(cdp, 'favorite saved in view mode', """document.querySelector('.entry-favorite')?.ariaPressed === 'true' &&
                    !!document.querySelector('.vault-item[data-favorite=true]') && !document.querySelector('.entry-editor') && !testState.pending""")
                await cdp.eval_js("press('Edit')")
                await wait_until(cdp, 'edit keeps favorite', "document.querySelector('.entry-editor .checkbox-row input')?.checked")
                await cdp.eval_js("fillField('.form-grid > input[required]', 'Альфа Почта — Synthetic · Saved favorite'); press('Save')")
                await wait_until(cdp, 'edit after starring without false version conflict', """!document.querySelector('.entry-editor') &&
                    document.querySelector('.vault-item[data-favorite=true]')?.textContent.includes('Saved favorite') && !testState.pending""", timeout_sec=5)
                await wait_until(cdp, 'vault visible after closing detail', "visible(document.querySelector('[data-tab=favorites]'))")
                await cdp.eval_js("press('Favorites'); document.querySelector('.entry-row button').click()")
                await wait_until(cdp, 'favorite after reopening', "document.querySelector('.entry-favorite')?.ariaPressed === 'true'")
                await cdp.eval_js("document.querySelector('.entry-favorite').click()")
                await wait_until(cdp, 'removed from favorites in place', """document.querySelector('.entry-favorite')?.ariaPressed === 'false' &&
                    !document.querySelector('.entry-row') && !!document.querySelector('.password-history-open') && !testState.pending""")
                report['favoriteFromDetail'] = True
            await cdp.eval_js("press('Close')")
            assert await cdp.eval_js("testWrites === 3 && !document.querySelector('.copy-toast').textContent && document.querySelector('.operation-feedback').textContent === ''")
            report["confirmedCopy"] = True
            await cdp.eval_js("press('Recent'); fillField('input[type=search]', 'not-present')")
            await wait_until(cdp, "recent tab filters the query", "!document.querySelector('li.entry-row') && visible(document.querySelector('[data-tab=recent][aria-pressed=true]'))")
            await cdp.eval_js("press('Search all entries')")
            assert await cdp.eval_js("document.querySelector('input[type=search]').value === 'not-present' && document.querySelector('[data-tab=all]').ariaPressed === 'true'")
            await cdp.eval_js("fillField('input[type=search]', '')")
            await wait_until(cdp, "query reset", "document.querySelectorAll('li.entry-row').length === 1")
            # 11b. Filter sheet focus and close-button clearance
            await cdp.eval_js("document.querySelector('.filter-button').click()")
            await wait_until(cdp, "filter sheet opened", "!!document.querySelector('dialog.filter-sheet[open]')")
            filter_check = await cdp.eval_js(
                """(() => {
                    const dlg = document.querySelector('dialog.filter-sheet[open]');
                    const title = dlg.querySelector('h2');
                    const close = dlg.querySelector('button.icon-only');
                    const first = dlg.querySelector('button[aria-pressed]');
                    const dr = dlg.getBoundingClientRect();
                    const cr = close.getBoundingClientRect();
                    const fr = first.getBoundingClientRect();
                    const res = {
                        activeIsTitle: document.activeElement === title,
                        activeIsClose: document.activeElement === close,
                        closeSizeOk: cr.width >= 44 && cr.height >= 44,
                        gapCloseToFirst: Math.round((fr.top - cr.bottom) * 10) / 10,
                        insideSheet: cr.left >= dr.left && cr.right <= dr.right && cr.top >= dr.top,
                        overflowX: dlg.scrollWidth > dlg.clientWidth,
                    };
                    close.click();
                    return res;
                })()"""
            )
            assert filter_check["activeIsTitle"] and not filter_check["activeIsClose"], f"Bad filter focus: {filter_check}"
            assert filter_check["closeSizeOk"] and filter_check["insideSheet"] and not filter_check["overflowX"], f"Bad filter layout: {filter_check}"
            assert filter_check["gapCloseToFirst"] >= 10, f"Filter close overlaps first row: {filter_check}"
            await wait_until(cdp, "filter sheet closed", "!document.querySelector('dialog.filter-sheet[open]')")
            report["filterSheetFocusAndGap"] = filter_check
            header_check = await cdp.eval_js("""(() => {
                const s = getComputedStyle(document.querySelector('.shell-header'));
                return { bg: s.backgroundColor, bgImg: s.backgroundImage, backdrop: s.backdropFilter, mask: s.maskImage || 'none' };
            })()""")
            assert header_check["bg"] not in ("transparent", "rgba(0, 0, 0, 0)") and header_check["bgImg"] == "none" and header_check["backdrop"] == "none", f"Bad header style: {header_check}"
            report["headerOpaque"] = header_check
            # 11b-2. Tags: create on an entry, edit, filter, rename, merge and delete
            async def tag_layout(name):
                for width in (320, 390):
                    await cdp.send("Emulation.setDeviceMetricsOverride", {"width": width, "height": 820, "deviceScaleFactor": 1, "mobile": True})
                    bad = await cdp.eval_js("""(() => {
                        const root = document.querySelector('dialog[open]') || document.documentElement;
                        const out = [...root.querySelectorAll('button, input:not([type=checkbox])')].filter(visible).filter(b => {
                            const r = b.getBoundingClientRect(); return r.left < 0 || r.right > innerWidth + 1 || r.height < 36; });
                        return root.scrollWidth > root.clientWidth ? ['overflow'] : out.map(b => b.className + ':' + b.textContent);
                    })()""")
                    assert not bad, f"{name} at {width}: {bad}"
                if SHOTS:
                    for theme in ("light", "dark"):
                        await cdp.eval_js(f"window.oldTheme ??= document.documentElement.dataset.theme; document.documentElement.dataset.theme = '{theme}'")
                        await asyncio.sleep(0.3)  # button colors fade for 120 ms
                        shot = await cdp.send("Page.captureScreenshot", {"format": "png"})
                        (SHOTS / f"{name}-{theme}.png").write_bytes(base64.b64decode(shot["data"]))
                    await cdp.eval_js("document.documentElement.dataset.theme = window.oldTheme")
            await cdp.eval_js("document.querySelector('.entry-row button').click()")
            await wait_until(cdp, "add tag on the entry", "visible(document.querySelector('.entry-detail .tag-add'))")
            await tag_layout("detail-empty")
            await cdp.eval_js("press('Add tag')")
            await wait_until(cdp, "tag sheet", "document.activeElement === document.querySelector('.tag-picker[open] input')")
            await cdp.eval_js("fillField('.tag-picker input', 'Семья')")
            await tag_layout("picker-new")
            await cdp.eval_js("press('Create tag')")
            await wait_until(cdp, "new tag selected", "document.querySelector('.tag-picker [aria-pressed=true]')?.textContent === 'Семья'")
            # An unmatched name still in the field is created by Done.
            await cdp.eval_js("fillField('.tag-picker input', 'Travel documents and tickets'); press('Done')")
            await wait_until(cdp, "both tags on the entry", "!document.querySelector('.tag-picker[open]') && document.querySelectorAll('.entry-detail .tag-chip:not(.tag-add)').length === 2 && !document.querySelector('.workspace').inert")
            await tag_layout("detail-tags")
            await cdp.eval_js("press('Семья')")
            await wait_until(cdp, "sheet with choices", "document.querySelectorAll('.tag-picker[open] [aria-pressed=true]').length === 2 && document.activeElement.id === 'tag-picker-title'")
            await tag_layout("picker")
            await cdp.eval_js("document.querySelector('.tag-picker').close(); press('Edit')")
            await wait_until(cdp, "tags in the editor", "document.querySelectorAll('.entry-editor .tag-removable').length === 2")
            await tag_layout("editor")
            await cdp.eval_js("press('Remove tag: Travel'); press('Save')")
            await wait_until(cdp, "tag shown in the list", "!document.querySelector('.entry-editor') && document.querySelector('.entry-tags')?.textContent === 'Семья' && !testState.pending")
            await tag_layout("list")
            await cdp.eval_js("document.querySelector('.filter-button').click(); [...document.querySelectorAll('.filter-sheet .tag-chip')].find(b => b.textContent.startsWith('Travel')).click()")
            await wait_until(cdp, "unused tag matches nothing", "document.querySelector('.filter-show').textContent === 'No matching entries' && !document.querySelector('.entry-row')")
            await cdp.eval_js("[...document.querySelectorAll('.filter-sheet .tag-chip')].find(b => b.textContent === 'Семья').click()")
            await wait_until(cdp, "any selected tag matches", "document.querySelector('.filter-show').textContent === 'Show 1 entry' && document.querySelectorAll('.entry-row').length === 1")
            await tag_layout("filter")
            await cdp.eval_js("document.querySelector('.filter-show').click()")
            assert await cdp.eval_js("document.querySelectorAll('.filter-chips button').length === 2 && document.querySelector('.filter-button').dataset.active === 'true'")
            await tag_layout("filtered")
            await cdp.eval_js("press('Profile'); press('My tags')")
            await wait_until(cdp, "tag manager", "document.querySelectorAll('.tag-row').length === 2")
            await tag_layout("manager")
            await cdp.eval_js("[...document.querySelectorAll('.tag-row')].find(b => b.textContent.startsWith('Travel')).click(); fillField('#tag-name', 'Trips')")
            await tag_layout("rename")
            await cdp.eval_js("press('Save')")
            await wait_until(cdp, "tag renamed", "!document.querySelector('.tag-dialog[open]') && [...document.querySelectorAll('.tag-row strong')].some(x => x.textContent === 'Trips')")
            await cdp.eval_js("[...document.querySelectorAll('.tag-row')].find(b => b.textContent.startsWith('Trips')).click(); fillField('#tag-name', 'семья'); press('Save')")
            assert await cdp.eval_js("document.querySelector('.tag-dialog h2').textContent === 'Merge tags?'")
            await tag_layout("merge")
            await cdp.eval_js("press('Merge')")
            await wait_until(cdp, "tags merged", "document.querySelectorAll('.tag-row').length === 1 && !document.querySelector('.tag-dialog[open]')")
            await cdp.eval_js("document.querySelector('.tag-row').click(); press('Delete tag')")
            await tag_layout("delete")
            await cdp.eval_js("press('Delete tag')")
            await wait_until(cdp, "tag deleted", "!document.querySelector('.tag-row') && !document.querySelector('.tag-dialog[open]') && !testState.pending")
            await cdp.eval_js("press('Close')")
            await wait_until(cdp, "profile after tags", "visible(document.querySelector('.profile-menu'))")
            await cdp.eval_js("press('Back')")
            await wait_until(cdp, "deleted tag leaves the filter", "document.querySelectorAll('.entry-row').length === 1 && !document.querySelector('.entry-tags') && !visible(document.querySelector('.filter-chips'))")
            report["tags"] = True
            # 11c. mSecure CSV import end-to-end (secret-free preview, commit, duplicate re-check, cleanup)
            await cdp.eval_js("press('Profile'); press('Import from mSecure')")
            await wait_until(cdp, "mSecure import intro", "visible(document.querySelector('input[data-ms=file]'))")
            ms_csv = (
                "mSecure6 CSV export file\n"
                "MS E2E Login,Login,,,Website|2|https://ms.example.test,Username|7|msuser,Password|8||ms-secret-pipe\n"
                "MS E2E Card,Credit Card,,,Card Number|12|4532015112830366,MysteryCode|9|1234\n"
                "MS E2E Note,Bank Account,,,Account|6|000777\n"
            )
            await cdp.eval_js(
                """((csv) => {
                    const input = document.querySelector('input[data-ms=file]');
                    const dt = new DataTransfer();
                    dt.items.add(new File([csv], 'msecure-e2e.csv', { type: 'text/csv' }));
                    input.files = dt.files;
                    input.dispatchEvent(new Event('change', { bubbles: true }));
                })(""" + json.dumps(ms_csv) + ")"
            )
            await wait_until(cdp, "mSecure preview rendered", "visible(document.querySelector('button[data-ms=confirm]'))")
            ms_preview_text = await cdp.eval_js("document.querySelector('.msecure-import-panel').innerText")
            assert "ms-secret-pipe" not in ms_preview_text, "mSecure preview leaked password!"
            assert "4532015112830366" not in ms_preview_text, "mSecure preview leaked card number!"
            assert "000777" not in ms_preview_text, "mSecure preview leaked account number!"
            assert "3" in ms_preview_text, f"Unexpected mSecure preview summary: {ms_preview_text}"
            await cdp.eval_js("document.querySelector('button[data-ms=confirm]').click()")
            await wait_until(cdp, "mSecure import finished", "document.querySelector('.msecure-import-panel')?.dataset.step === 'done'", timeout_sec=15)
            ms_done_text = await cdp.eval_js("document.querySelector('.msecure-import-panel').innerText")
            assert "Imported: 3" in ms_done_text and "Skipped: 0" in ms_done_text and "Failed: 0" in ms_done_text, f"Unexpected mSecure import result: {ms_done_text}"
            await cdp.eval_js("press('Done')")
            await wait_until(cdp, "back to profile after mSecure import", "visible(document.querySelector('.profile-menu'))")
            # Re-import same CSV: all 3 should now be classified as disabled duplicates
            await cdp.eval_js("press('Import from mSecure')")
            await wait_until(cdp, "mSecure re-import intro", "visible(document.querySelector('input[data-ms=file]'))")
            await cdp.eval_js(
                """((csv) => {
                    const input = document.querySelector('input[data-ms=file]');
                    const dt = new DataTransfer();
                    dt.items.add(new File([csv], 'msecure-e2e.csv', { type: 'text/csv' }));
                    input.files = dt.files;
                    input.dispatchEvent(new Event('change', { bubbles: true }));
                })(""" + json.dumps(ms_csv) + ")"
            )
            await wait_until(cdp, "mSecure re-import preview", "visible(document.querySelector('button[data-ms=confirm]'))")
            dup_check = await cdp.eval_js("""(() => {
                const cbs = [...document.querySelectorAll('.msecure-item input[type=checkbox]')];
                const btn = document.querySelector('button[data-ms=confirm]');
                return {
                    count: cbs.length,
                    allDisabledAndUnchecked: cbs.length === 3 && cbs.every(cb => cb.disabled && !cb.checked),
                    confirmDisabled: !!btn && btn.disabled,
                };
            })()""")
            assert dup_check == {"count": 3, "allDisabledAndUnchecked": True, "confirmDisabled": True}, f"Bad mSecure duplicate check: {dup_check}"
            await cdp.eval_js("press('Cancel'); press('Back to profile')")
            await wait_until(cdp, "profile after mSecure duplicate check", "visible(document.querySelector('.profile-menu'))")
            # Verify search finds imported login, then delete all 3 synthetic imported entries
            await cdp.eval_js("document.querySelector('.shell-bar [data-icon=back]').click()")
            await wait_until(cdp, "vault with imported entries", "document.querySelectorAll('li.entry-row').length === 4")
            await cdp.eval_js("fillField('input[type=search]', 'MS E2E Login')")
            await wait_until(cdp, "mSecure imported login searchable", "document.querySelectorAll('li.entry-row').length === 1")
            await cdp.eval_js("fillField('input[type=search]', '')")
            await wait_until(cdp, "reset after mSecure search", "document.querySelectorAll('li.entry-row').length === 4")
            for ms_title in ["MS E2E Login"]:
                await cdp.eval_js(f"""(() => {{
                    const row = [...document.querySelectorAll('li.entry-row button')].find(b => b.textContent.includes({json.dumps(ms_title)}));
                    if (row) row.click();
                }})()""")
                await wait_until(cdp, f"opened {ms_title}", "visible(document.querySelector('.entry-detail'))")
                await cdp.eval_js("press('Delete')")
                await wait_until(cdp, f"confirm delete {ms_title}", "visible(document.querySelector('.entry-delete-confirm'))")
                await cdp.eval_js("document.querySelector('.entry-delete-confirm').click()")
                await wait_until(cdp, f"deleted {ms_title}", "!document.querySelector('.entry-detail') && !testState.pending")
            # Backup & Restore > Delete entries: filter by type, wrong then right master password
            await cdp.eval_js("window.bk = key => document.querySelector(`[data-bk=${key}]`); press('Profile'); press('Backup & Restore')")
            await wait_until(cdp, "delete entries action", "visible(bk('open-clear'))")
            await tag_layout("clear-home")
            await cdp.eval_js("bk('open-clear').click()")
            await wait_until(cdp, "whole vault scope", "bk('clear-scope').textContent === 'Will delete the whole vault: 3 entries'")
            await cdp.eval_js("[...document.querySelectorAll('[data-step-panel=clear] .tag-chip')].filter(c => /card|note/i.test(c.textContent)).forEach(c => c.click())")
            assert await cdp.eval_js("bk('clear-scope').textContent") == "Will delete 2 of 3 entries"
            await tag_layout("clear-filter")
            await cdp.eval_js("bk('clear-next').click()")
            for attempt in ("wrong password", SYNTHETIC_MASTER):
                await cdp.eval_js(f"fillField('[data-bk=clear-master-pw]', {json.dumps(attempt)}); bk('clear-ack').click()")
                await tag_layout("clear-confirm")
                await cdp.eval_js("bk('clear-submit').click()")
                if attempt != SYNTHETIC_MASTER:
                    await wait_until(cdp, "wrong password refused", "visible(bk('clear-error')) && !bk('clear-ack').checked")
            await wait_until(cdp, "entries cleared", "visible(bk('clear-done')) && bk('clear-done').textContent === 'Deleted: 2 entries.' && !testState.pending")
            await tag_layout("clear-done")
            report["clearEntries"] = True
            await cdp.eval_js("press('Close')")
            await wait_until(cdp, "profile after clearing", "visible(document.querySelector('.profile-menu'))")
            await cdp.eval_js("press('Back')")
            await wait_until(cdp, "restored 1 entry row after mSecure cleanup", "document.querySelectorAll('li.entry-row').length === 1")
            # More than two batches of 50 must leave without pressing Sync or waiting for the 60 s poll.
            bulk_csv = "mSecure6 CSV export file\n" + "".join(f"MS Bulk {i},Bank Account,,,Account|6|{i}\n" for i in range(120))
            await cdp.eval_js("press('Profile'); press('Import from mSecure')")
            await wait_until(cdp, "bulk import intro", "visible(document.querySelector('input[data-ms=file]'))")
            await cdp.eval_js("""((csv) => {
                const input = document.querySelector('input[data-ms=file]'), dt = new DataTransfer();
                dt.items.add(new File([csv], 'bulk.csv', { type: 'text/csv' }));
                input.files = dt.files; input.dispatchEvent(new Event('change', { bubbles: true }));
            })(""" + json.dumps(bulk_csv) + ")")
            await wait_until(cdp, "bulk preview", "visible(document.querySelector('button[data-ms=confirm]'))")
            await cdp.eval_js("document.querySelector('button[data-ms=confirm]').click()")
            await wait_until(cdp, "bulk import finished", "document.querySelector('.msecure-import-panel')?.dataset.step === 'done'", timeout_sec=30)
            await wait_until(cdp, "bulk queue sent by itself", "!testState.pending && !testState.busy", timeout_sec=20)
            await cdp.eval_js("press('Done')")
            await wait_until(cdp, "profile after bulk import", "visible(document.querySelector('.profile-menu'))")
            await cdp.eval_js("press('Backup & Restore'); bk('open-clear').click()")
            await wait_until(cdp, "bulk clear list", "bk('clear-scope').textContent.includes('121')")
            await cdp.eval_js("[...document.querySelectorAll('[data-step-panel=clear] .tag-chip')].filter(c => /note/i.test(c.textContent)).forEach(c => c.click()); bk('clear-next').click()")
            await cdp.eval_js(f"fillField('[data-bk=clear-master-pw]', {json.dumps(SYNTHETIC_MASTER)}); bk('clear-ack').click(); bk('clear-submit').click()")
            await wait_until(cdp, "bulk entries cleared", "visible(bk('clear-done')) && bk('clear-done').textContent === 'Deleted: 120 entries.'", timeout_sec=30)
            await wait_until(cdp, "bulk deletions sent by themselves", "!testState.pending && !testState.busy", timeout_sec=20)
            report["queueDrainedAutomatically"] = True
            await cdp.eval_js("press('Close')")
            await wait_until(cdp, "profile after bulk sync", "visible(document.querySelector('.profile-menu'))")
            await cdp.eval_js("press('Back')")
            await wait_until(cdp, "1 entry row after bulk sync", "document.querySelectorAll('li.entry-row').length === 1")
            report["msecureImportE2E"] = {"imported": 3, "duplicatesDetected": 3, "previewSecretFree": True, "cleanedUp": True}
            # 12. Local diagnostics, without the canary
            await cdp.eval_js("press('Profile'); press('Synchronization'); press('Diagnostics')")
            diag_text = await wait_until(
                cdp,
                "Diagnostics panel rendered",
                """(() => {
                    const pre = document.querySelector('.vault-shell pre');
                    return pre && pre.textContent.includes('Mode: Unlocked') ? pre.textContent : '';
                })()""",
            )
            assert canary_pw not in diag_text, "R5 VIOLATION: canary password leaked into Diagnostics UI!"
            assert "SyntheticЁMaster#2026!" not in diag_text, "R5 VIOLATION: master passphrase leaked into Diagnostics UI!"
            report["diagnosticsClean"] = True

            # 12b. Gate 2 Real Browser Offline Card OCR (HTML <canvas> font rendering -> PNG File -> AK0 suggestions)
            await cdp.eval_js("press('Close')")
            await cdp.eval_js("press('Back'); press('Backup & Restore')")
            await cdp.eval_js("""(() => {
                window.holdExport = true;
                press('Create backup'); press('Without password');
                fillField('[data-bk=master-pw]', crypto.randomUUID());
                press('Create backup file');
                press('Close');
            })()""")
            await cdp.eval_js("press('Backup & Restore'); releaseExport()")
            assert await cdp.eval_js("!document.querySelector('.workspace').innerText.includes('Master password verification failed')"), "late export result reached a new panel"
            await cdp.eval_js("press('Close')")
            await cdp.eval_js("press('Banks')")
            await wait_until(
                cdp,
                "Bank manager rendered",
                """(() => !!document.querySelector('input[placeholder="Bank name"]'))()""",
            )
            await cdp.eval_js(
                """(() => {
                    const inp = document.querySelector('input[placeholder="Bank name"]');
                    inp.value = 'Nordic Bank';
                    const addBtn = [...document.querySelectorAll('.vault-shell button')].find(b => b.textContent.trim() === 'Add bank');
                    addBtn.click();
                })()"""
            )
            await wait_until(
                cdp,
                "Active bank Nordic Bank saved",
                """!document.querySelector('.workspace').inert &&
                    [...document.querySelectorAll('.workspace li input')].some(i => i.value === 'Nordic Bank')""",
            )
            await cdp.eval_js("fillField('input[placeholder=\"Bank name\"]', 'Unused'); press('Add bank')")
            await wait_until(cdp, "two personal banks", "document.querySelectorAll('.bank-delete').length === 2 && testState.pending === 0")
            await cdp.eval_js("""window.unusedBank = () => [...document.querySelectorAll('.workspace li')].find(x => x.querySelector('input')?.value === 'Unused');
                unusedBank().querySelector('.bank-delete').click(); unusedBank().querySelector('.bank-delete-confirm').click()""")
            await wait_until(cdp, "unused bank deleted", "!unusedBank() && document.querySelectorAll('.bank-delete').length === 1")
            report["bankDeletion"] = True
            await cdp.eval_js("press('Close')")
            await cdp.eval_js("press('Back'); press('Add entry'); press('Payment card')")
            await wait_until(
                cdp,
                "Payment card editor with offline OCR input rendered",
                """(() => !!document.querySelector('input.card-ocr-file-input'))()""",
            )
            await cdp.eval_js(
                """(async () => {
                    document.querySelector('.card-scan summary').click();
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
                    window.syntheticCard = canvas;
                })()"""
            )
            await check_card_camera(cdp)
            report['cardCameraPreview'] = True
            await cdp.eval_js(
                """(async () => {
                    const canvas = window.syntheticCard;
                    delete window.syntheticCard;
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
                    const txt = (b && !b.hidden) ? b.textContent.trim() : '';
                    return (txt && txt !== 'Recognizing card text…') ? txt : '';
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
                    const dialog = document.querySelector('.leave-draft[open]');
                    if (!dialog) throw new Error('Missing draft decision');
                    dialog.querySelector('.danger').click();
                    return {
                        cardNumber: valAfter('Card number'),
                        expiration: valAfter('Expiration (MM/YY)'),
                        cardholder: valAfter('Cardholder'),
                        bankSelected: valAfter('Bank') !== '',
                        cvv: valAfter('CVV'),
                        pin: valAfter('PIN'),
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

            # 12b2. Inline required-field validation & scroll-to-first-error on PaymentCard
            await cdp.eval_js("press('Add entry'); press('Payment card')")
            await wait_until(
                cdp,
                "PaymentCard editor opened for inline validation check",
                "!!document.querySelector('#entry-title')",
            )
            await cdp.eval_js(
                """(() => {
                    const ex = document.querySelector('details.editor-extras');
                    if (ex) ex.open = true;
                    const save = [...document.querySelectorAll('.editor-dock button.primary')][0];
                    save?.scrollIntoView({ behavior: 'instant', block: 'end' });
                    save?.click();
                })()"""
            )
            await wait_until(
                cdp,
                "Inline title error visible and scrolled into view",
                """(() => {
                    const inp = document.getElementById('entry-title');
                    const err = document.getElementById('entry-error-title');
                    if (!inp || !err || err.hidden) return false;
                    const r = inp.getBoundingClientRect();
                    const er = err.getBoundingClientRect();
                    const dock = document.querySelector('.editor-dock')?.getBoundingClientRect();
                    const maxBottom = dock ? dock.top : innerHeight;
                    const describedBy = (inp.getAttribute('aria-describedby') || '').split(/\\s+/);
                    return inp.getAttribute('aria-invalid') === 'true' &&
                        describedBy.includes('entry-error-title') &&
                        document.activeElement === inp &&
                        r.top >= 0 && r.bottom <= maxBottom &&
                        er.top >= r.bottom - 1 && er.bottom <= maxBottom &&
                        err.textContent.trim().length > 0;
                })()""",
            )
            inline_err_cleared = await cdp.eval_js(
                """(() => {
                    const inp = document.getElementById('entry-title');
                    inp.value = 'Test Card';
                    inp.dispatchEvent(new Event('input'));
                    const err = document.getElementById('entry-error-title');
                    return err?.hidden === true && !inp.hasAttribute('aria-invalid');
                })()"""
            )
            assert inline_err_cleared, "Inline error did not clear after filling Title"
            report["inlineValidationScroll"] = True

            # 12b3. Card number 4-digit block formatting during input and detail display
            card_fmt_input = await cdp.eval_js(
                """(() => {
                    const lbl = [...document.querySelectorAll('.form-grid label')]
                        .find(l => l.textContent.trim() === 'Card number');
                    const inp = lbl ? document.getElementById(lbl.htmlFor) : null;
                    if (!inp) return null;
                    const noEye = !inp.parentElement?.querySelector('.field-eye');
                    inp.focus();
                    inp.value = '4532015112830366';
                    inp.setSelectionRange(16, 16);
                    inp.dispatchEvent(new InputEvent('input', { bubbles: true, inputType: 'insertFromPaste' }));
                    const afterPaste = { value: inp.value, start: inp.selectionStart, type: inp.type, inputMode: inp.inputMode, noEye };
                    // Insert a digit right before the first space and verify caret moves after it
                    inp.value = '45329 0151 1283 0366';
                    inp.setSelectionRange(5, 5);
                    inp.dispatchEvent(new InputEvent('input', { bubbles: true, inputType: 'insertText', data: '9' }));
                    const afterMidInsert = { value: inp.value, start: inp.selectionStart };
                    // Restore final 16-digit card number and save
                    inp.value = '4532015112830366';
                    inp.setSelectionRange(16, 16);
                    inp.dispatchEvent(new InputEvent('input', { bubbles: true, inputType: 'insertFromPaste' }));
                    const save = document.querySelector('.editor-dock button.primary');
                    save?.click();
                    return { afterPaste, afterMidInsert, finalVal: inp.value };
                })()"""
            )
            assert card_fmt_input == {
                "afterPaste": {"value": "4532 0151 1283 0366", "start": 19, "type": "text", "inputMode": "numeric", "noEye": True},
                "afterMidInsert": {"value": "4532 9015 1128 3036 6", "start": 6},
                "finalVal": "4532 0151 1283 0366",
            }, f"Unexpected card number input formatting: {card_fmt_input}"
            await wait_until(
                cdp,
                "Test Card saved and closed editor",
                "!document.querySelector('.entry-editor') && [...document.querySelectorAll('li.entry-row button')].some(b => b.textContent.includes('Test Card'))",
            )
            await cdp.eval_js(
                """(() => {
                    const row = [...document.querySelectorAll('li.entry-row button')].find(b => b.textContent.includes('Test Card'));
                    row?.click();
                })()"""
            )
            await wait_until(cdp, "Test Card detail opened", "visible(document.querySelector('.entry-detail'))")
            card_fmt_detail = await cdp.eval_js(
                """(() => {
                    const row = [...document.querySelectorAll('.entry-detail .detail-row')]
                        .find(r => r.querySelector('.detail-label')?.textContent.trim() === 'Card number');
                    if (!row) return null;
                    const val = row.querySelector('.detail-val');
                    const masked = val?.textContent ?? '';
                    const revealBtn = [...row.querySelectorAll('button')].find(b => b.textContent.trim() === 'Reveal');
                    revealBtn?.click();
                    const revealed = val?.textContent ?? '';
                    return { masked, revealed };
                })()"""
            )
            assert card_fmt_detail is not None and "4532" not in card_fmt_detail["masked"] and card_fmt_detail["revealed"] == "4532 0151 1283 0366", (
                f"Unexpected card number detail formatting: {card_fmt_detail}"
            )
            await cdp.eval_js("press('Delete')")
            await wait_until(cdp, "confirm delete Test Card", "visible(document.querySelector('.entry-delete-confirm'))")
            await cdp.eval_js("document.querySelector('.entry-delete-confirm').click()")
            await wait_until(cdp, "deleted Test Card", "!document.querySelector('.entry-detail') && !testState.pending")
            report["cardNumberGrouping"] = True

            # 12c. Gate 2 Real Browser WebAuthn PRF Device Auth Enrollment (A14/A15)!
            await cdp.eval_js("press('Profile'); press('Lock settings'); press('Quick unlock')")
            await wait_until(
                cdp,
                "Device auth enrollment form rendered on verified platform",
                """(() => [...document.querySelectorAll('.vault-shell button')].some(b => b.textContent.trim() === 'Enable device authentication'))()""",
            )
            await check_disclosure(cdp)
            if has_node_logs and browser == 'chrome':
                await check_enrollment_preparation(cdp)
                report['enrollmentPreparationFeedback'] = True
                await check_enrollment_feedback(cdp)
            await cdp.eval_js("fillField('.workspace input[type=password]', " + json.dumps(SYNTHETIC_MASTER) + "); press('Enable device authentication')")
            await wait_until(
                cdp,
                "WebAuthn PRF device authentication enrolled",
                """(() => (document.querySelector('.vault-shell')?.textContent || '').includes('Status: Enabled on this device'))()""",
                timeout_sec=15.0,
            )

            if has_node_logs and browser == 'chrome':
                await wait_until(cdp, 'durable enrollment after second prompt', """enrollReplies===3 && testCreates===3 && testGets===2 &&
                    document.querySelector('.enroll-diagnostics')?.textContent.includes('get_unconfirmed') &&
                    document.querySelector('.enroll-diagnostics')?.textContent.includes('saved')""")
                await cdp.eval_js('delete navigator.credentials.create; delete navigator.credentials.get')
                report['specificErrorAndSameCredentialFallback'] = True

            # B18: exercise the real worker and timer decision. Only the visibility signal
            # and an OS cancellation are simulated; no physical user authentication.
            await cdp.eval_js("press('Close')")
            await cdp.eval_js("press('Lock settings')")
            assert await cdp.eval_js("""(() => {
                const idle = document.querySelector('[name=idleTimeout]');
                const background = document.querySelector('[name=backgroundTimeout]');
                if (idle?.value !== '300000' || background?.value !== '60000') return false;
                background.value = '0'; background.dispatchEvent(new Event('change', {bubbles:true}));
                press('Save'); return true;
            })()"""), 'lock settings defaults'
            await wait_until(cdp, 'immediate background lock saved', "testState.background === 0 && !document.querySelector('[name=backgroundTimeout]')")
            await cdp.eval_js("""window.changeVisibility = value => {
                Object.defineProperty(document, 'visibilityState', {configurable:true, value});
                document.dispatchEvent(new Event('visibilitychange'));
            };
            window.unlockAttempts = 0;
            const systemGet = navigator.credentials.get.bind(navigator.credentials);
            navigator.credentials.get = async options => {
                window.unlockAttempts++;
                if (window.unlockAttempts === 1) throw new DOMException('cancelled','NotAllowedError');
                return systemGet(options);
            };
            changeVisibility('hidden')""")
            await wait_until(cdp, 'auto-locked before return', "testState.mode === 'Locked' && !visible(document.querySelector('.vault-shell'))")
            assert await cdp.eval_js("unlockAttempts === 0")
            await cdp.eval_js("changeVisibility('visible')")
            await wait_until(cdp, 'one cancelled system prompt', "unlockAttempts === 1 && !document.querySelector('[name=master]').disabled && testState.mode === 'Locked'")
            await cdp.eval_js("changeVisibility('hidden'); changeVisibility('visible')")
            await cdp.eval_js("new Promise(resolve => setTimeout(resolve, 200))")
            assert await cdp.eval_js("unlockAttempts === 1 && testState.mode === 'Locked'")
            await cdp.eval_js("press('Unlock with device')")
            await wait_until(cdp, 'explicit device retry', "unlockAttempts === 2 && testState.mode === 'Unlocked' && visible(document.querySelector('.entry-row'))")
            await cdp.eval_js("press('Lock')")
            await wait_until(cdp, 'manual lock', "testState.mode === 'Locked' && visible(document.querySelector('[name=master]'))")
            await cdp.eval_js("changeVisibility('hidden'); changeVisibility('visible')")
            await cdp.eval_js("new Promise(resolve => setTimeout(resolve, 200))")
            assert await cdp.eval_js("unlockAttempts === 2 && testState.mode === 'Locked'")
            if has_node_logs:
                await check_slow_unlock(cdp, unlock_synthetic, device=True)
                report['localBeforeStatusDeviceAndTimeout'] = True
            else:
                await cdp.eval_js("press('Unlock with device')")
            await wait_until(cdp, 'manual device retry', "unlockAttempts === 3 && testState.mode === 'Unlocked' && visible(document.querySelector('.entry-row'))")
            await cdp.eval_js("changeVisibility('hidden')")
            await wait_until(cdp, 'new auto-lock', "testState.mode === 'Locked'")
            await cdp.eval_js("changeVisibility('visible')")
            await wait_until(cdp, 'automatic system unlock', "unlockAttempts === 4 && testState.mode === 'Unlocked' && visible(document.querySelector('.entry-row'))")
            await cdp.eval_js("delete document.visibilityState; delete navigator.credentials.get")
            assert await cdp.eval_js("testErrors === 0 && document.querySelector('[data-tab=all]').ariaPressed === 'true'")
            report["autoLockSingleAttempt"] = True

            # 13. Lock vault -> TRUE AIRPLANE MODE (CDP Network offline=True) -> Cold Reload from SW Cache
            #     -> Offline Unlock with WebAuthn PRF -> Decrypt IndexedDB -> Offline Export with Device Auth!
            await cdp.eval_js(
                """(() => {
                    press('Lock');
                })()"""
            )
            await wait_until(
                cdp,
                "Mode: Locked after Lock click",
                "testState.mode === 'Locked' && document.querySelector('.vault-shell').hidden && !document.querySelector('.entry-row') && !document.querySelector('[name=master]').value && testWrites === 3 && testErrors === 0",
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
                        return document.readyState === 'complete' && window.testState?.mode === 'Locked' &&
                            [...document.querySelectorAll('button')].some(b => visible(b) && b.textContent.startsWith('Unlock with device'));
                    } catch { return false; }
                })()""",
                timeout_sec=15.0,
            )

            await cdp.eval_js(
                """(() => {
                    const daBtn = [...document.querySelectorAll('button')].find(b => b.textContent.trim() === 'Unlock with device authentication');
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
            await cdp.eval_js("press('Profile'); press('Backup & Restore')")
            await wait_until(cdp, 'backup options', "visible(document.querySelector('[data-bk=create]'))")
            await cdp.eval_js("press('Create backup'); press('Without password')")
            assert await cdp.eval_js("""visible(document.querySelector('[data-bk=submit-device]')) &&
                ![...document.querySelectorAll('.workspace input[type=checkbox]')].some(visible)""")
            await cdp.eval_js("""window.previousDate = document.querySelector('[data-bk=meta-backup]').textContent;
                window.downloadCount = 0;
                HTMLAnchorElement.prototype.click = function() { if (this.download) window.downloadCount++; };
                press('Export with device auth')""")
            await wait_until(cdp, 'offline download requested via device auth',
                "downloadCount === 1 && visible(document.querySelector('[data-bk=confirm-yes]'))", timeout_sec=15.0)
            assert await cdp.eval_js("document.querySelector('[data-bk=meta-backup]').textContent === previousDate")
            await cdp.eval_js("document.querySelector('[data-bk=confirm-yes]').click()")
            await wait_until(cdp, 'offline confirmation durably recorded',
                "visible(document.querySelector('[data-bk=confirm-done]')) && document.querySelector('[data-bk=meta-backup]').textContent !== previousDate")
            await cdp.eval_js("document.querySelector('[data-bk=confirm-done]').click(); press('Create backup')")
            assert await cdp.eval_js("""downloadCount === 1 && visible(document.querySelector('[data-bk=format-encrypted]')) &&
                visible(document.querySelector('[data-bk=format-plaintext]')) && !visible(document.querySelector('[data-bk=master-pw]'))""")
            report["backupFormatAndConfirmation"] = True
            report["offlineDeviceAuthBackupExport"] = True

            # Disable Device Auth while unlocked in Airplane Mode (A15: zero extra prompt!)
            await cdp.eval_js("press('Close')")
            await cdp.eval_js("press('Lock settings'); press('Quick unlock')")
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
            await cdp.eval_js("press('Close')")
            await cdp.eval_js("press('Account'); press('Sign out on this device')")
            await wait_until(cdp, "one confirmation", "document.querySelectorAll('dialog[open]').length === 1")
            await cdp.eval_js("document.querySelector('dialog[open] button.danger').click()")
            await wait_until(cdp, "Signed out after wipe", """testState.mode === 'SignedOut' &&
                !localStorage.getItem('pwdmngr:v1:active-profile') && visible(document.querySelector('.auth-choices'))""")
            assert await cdp.eval_js("testErrors === 0")
            report["signOutStatus"] = "SignedOut"

            # 15. Verify Worker privacy-safe logs have ZERO canary secrets (R5) when using Node E2E server
            if has_node_logs:
                # A new account with two server records and no local profile. Fail page two once.
                assert await cdp.eval_js("""(async () => {
                    const r = await fetch('/__e2e/first-load', {method:'POST'});
                    if (!r.ok) return false;
                    const f = await r.json();
                    window.supplyCurrent = selector => fillField(selector, f.password);
                    window.unlockFixture = () => { fillField('[name=master]', f.password); press('Unlock'); };
                    window.loginFixture = () => {
                        fillField('[name=username]', f.username); fillField('[name=master]', f.password); press('Sign in');
                    };
                    window.earlyVault = false; window.observeFirstLoad = true;
                    press('Sign in'); loginFixture(); return true;
                })()"""), "local first-load fixture failed"
                await wait_until(cdp, "interrupted pull", "document.querySelector('.operation-feedback').textContent.includes('whole vault')")
                assert await cdp.eval_js("""!earlyVault && !localStorage.getItem('pwdmngr:v1:active-profile') &&
                    !visible(document.querySelector('.vault-shell')) && !document.querySelector('.entry-row')""")
                # If local profile persistence fails, even a complete download may not open.
                await cdp.eval_js("""window.profileWriteRejected = false;
                    const write = Storage.prototype.setItem;
                    Storage.prototype.setItem = function(k, v) {
                        if (k === 'pwdmngr:v1:active-profile') {
                            Storage.prototype.setItem = write;
                            window.profileWriteRejected = true;
                            throw new DOMException('full', 'QuotaExceededError');
                        }
                        return write.call(this, k, v);
                    };
                    loginFixture()""")
                await wait_until(cdp, "profile write attempted", "window.profileWriteRejected")
                await wait_until(cdp, "profile write refused", "document.querySelector('.operation-feedback').textContent.includes('local sign-in')")
                assert await cdp.eval_js("!visible(document.querySelector('.vault-shell')) && !localStorage.getItem('pwdmngr:v1:active-profile') && testErrors === 0")
                report["profileWriteRefused"] = True
                await cdp.eval_js("loginFixture()")
                await wait_until(cdp, "first load retry", "testState.mode === 'Unlocked' && document.querySelectorAll('.entry-row').length === 2")
                assert await cdp.eval_js("!earlyVault && testErrors === 0 && !!localStorage.getItem('pwdmngr:v1:active-profile')")
                # Lock without discarding the editor. Own deletion must consume its durable draft.
                await cdp.eval_js("press('Profile')")
                assert await cdp.eval_js("""['Account','Devices','Family','Lock settings'].every(name =>
                    [...document.querySelectorAll('.profile-menu button')].some(b => visible(b) && b.textContent.startsWith(name)))"""), "administrator profile routes"
                await cdp.eval_js("press('Account')")
                assert await cdp.eval_js("""visible(document.querySelector('.account-identity strong')) && !document.querySelector('.account-identity input') &&
                    document.querySelector('.account-identity').textContent.includes('Administrator') && document.documentElement.scrollWidth <= innerWidth""")
                await cdp.eval_js("press('Back'); press('Back')")
                report["adminProfile"] = True
                await cdp.eval_js("press('Lock')")
                await wait_until(cdp, 'lock before peer edit', "testState.mode==='Locked' && visible(document.querySelector('[name=master]'))")
                await cdp.eval_js(f"({STATUS_CONTROL})('hold')")
                try:
                    await cdp.eval_js("unlockFixture()")
                    await wait_until(cdp, 'status pending before edit', STATUS_WAITING)
                    await wait_until(cdp, 'two local notes', "document.querySelectorAll('.entry-row').length===2 && testState.busy")
                    await cdp.eval_js("[...document.querySelectorAll('.entry-row')].find(row=>row.textContent.includes('Fixture 1')).querySelector('button').click()")
                    await wait_until(cdp, "fixture detail", "!!document.querySelector('.entry-delete-confirm')")
                    await cdp.eval_js("press('Edit'); window.savedDraft = false; fillField('.form-grid > input[required]', 'Unfinished')")
                    await wait_until(cdp, "draft stored before lock", "window.savedDraft === true")
                    assert await cdp.eval_js(f"({STATUS_CONTROL})('peer-update').then(r=>r.waiting)")
                finally:
                    await cdp.eval_js(f"({STATUS_CONTROL})('release')")
                await wait_until(cdp, 'remote update behind intact editor', """!testState.busy && !testState.failed && testState.seq===3 &&
                    [...document.querySelectorAll('.entry-row')].some(row=>row.textContent.includes('Fixture 2 updated')) &&
                    visible(document.querySelector('.form-grid')) && document.querySelector('.form-grid > input[required]').value==='Unfinished'""")
                report['peerUpdatePreservedEditor'] = True
                await cdp.eval_js("press('Lock')")
                await wait_until(cdp, "fixture locked", "testState.mode === 'Locked' && visible(document.querySelector('[name=master]'))")
                await cdp.eval_js("unlockFixture()")
                await wait_until(cdp, "reopened fixture", "testState.mode === 'Unlocked' && document.querySelectorAll('.entry-row').length === 2")
                await cdp.eval_js("[...document.querySelectorAll('.entry-row')].find(row=>row.textContent.includes('Fixture 1')).querySelector('button').click()")
                await wait_until(cdp, "draft warning", "document.querySelector('.entry-delete-confirm')?.textContent === 'Delete entry and draft'")
                await cdp.eval_js("document.querySelector('.entry-favorite').click()")
                await wait_until(cdp, 'favorite keeps linked draft', """document.querySelector('.entry-favorite')?.ariaPressed === 'true' &&
                    testState.drafts === 1 && !testState.pending && !testState.busy && testState.seq >= 4""")
                await cdp.eval_js("press('Delete'); window.failOnce='delete_entry'; press('Delete entry and draft')")
                await wait_until(cdp, "delete refused", "document.querySelector('.operation-feedback').textContent.includes('not deleted')")
                assert await cdp.eval_js("visible(document.querySelector('.entry-delete-confirm')) && testState.drafts === 1")
                await cdp.eval_js("press('Delete entry and draft')")
                await wait_until(cdp, "entry and local draft removed", "document.querySelectorAll('.entry-row').length === 1 && testState.drafts === 0 && !document.querySelector('.entry-delete-confirm')")
                report["entryAndDraftDeletion"] = True
                await cdp.eval_js("press('Profile'); press('Banks'); fillField('input[placeholder=\"Bank name\"]','Linked'); press('Add bank')")
                await wait_until(cdp, "linked bank created", "visible(document.querySelector('.bank-delete')) && !testState.pending")
                await cdp.eval_js("press('Close')")
                await cdp.eval_js("press('Back'); press('Add entry'); press('Payment card')")
                await wait_until(cdp, "select bank in draft", "document.querySelector('.form-grid > select')?.options[1]?.textContent === 'Linked'")
                await cdp.eval_js("""window.savedDraft = false;
                    const bank = document.querySelector('.form-grid > select'); bank.selectedIndex = 1;
                    bank.dispatchEvent(new Event('change', {bubbles:true}))""")
                await wait_until(cdp, "linked untitled draft stored", "savedDraft && testState.drafts === 1")
                await cdp.eval_js("press('Lock')")
                await wait_until(cdp, "draft locked", "testState.mode === 'Locked' && visible(document.querySelector('[name=master]'))")
                await cdp.eval_js("unlockFixture()")
                await wait_until(cdp, "draft unlocked", "testState.mode === 'Unlocked' && testState.drafts === 1 && !testState.pending")
                await cdp.eval_js("press('Profile'); press('Banks')")
                await wait_until(cdp, "linked bank loaded", "visible(document.querySelector('.bank-delete'))")
                await cdp.eval_js("document.querySelector('.bank-delete').click(); press('Delete bank')")
                await wait_until(cdp, "draft prevents bank deletion", "document.querySelector('.operation-feedback').textContent.includes('draft on this device')")
                assert await cdp.eval_js("testState.drafts === 1 && visible(document.querySelector('.bank-delete')) && testErrors === 0")
                await cdp.eval_js("press('Close')")
                await cdp.eval_js("press('Back')")
                report["linkedDraftBlocksBankDeletion"] = True
                # B21: same-label connections stay distinguishable; only the other one is revoked.
                await cdp.eval_js("press('Profile'); press('Devices')")
                await wait_until(cdp, 'device list', "document.querySelectorAll('.access-device').length >= 2")
                await check_access_layout(cdp)
                assert await cdp.eval_js("""(() => {
                    const rows = [...document.querySelectorAll('.access-device')];
                    if (!rows[0].textContent.includes('Current browser') || !rows.every(r => r.textContent.includes('Signed in'))) return false;
                    window.initialConnections = rows.length; rows[0].querySelector('button').click();
                    return !document.querySelector('.access-panel input') && document.querySelector('.access-panel').innerText.includes('Go to account');
                })()""")
                await cdp.eval_js("press('Back to connections'); document.querySelectorAll('.access-device')[1].querySelector('button').click()")
                await cdp.eval_js("fillField('.access-panel input', crypto.randomUUID()); press('Disconnect')")
                await wait_until(cdp, 'revoke rejected', "document.querySelector('.access-message')?.textContent.includes('Incorrect current')")
                await cdp.eval_js("supplyCurrent('.access-panel input'); press('Disconnect')")
                await wait_until(cdp, 'only selected connection revoked', "document.querySelectorAll('.access-device').length === initialConnections-1 && document.querySelector('.access-device')?.textContent.includes('Current browser')")
                report["revokeOtherBrowser"] = True
                await cdp.eval_js("press('Back')")
                await cdp.eval_js("press('Family')")
                await wait_until(cdp, 'family loaded', "!!document.querySelector('.family-member') && !document.querySelector('.family-create')?.disabled")
                assert await cdp.eval_js("window.memberListLoaded === true"), 'member request not confirmed'
                assert await cdp.eval_js("window.inviteListLoaded === true"), 'invite request not confirmed'
                assert await cdp.eval_js("!document.querySelector('.family-notice')"), 'unexpected family notice'
                await check_access_layout(cdp)
                assert await cdp.eval_js("[...document.querySelectorAll('.family-member')].every(row => !row.textContent.includes('Administrator') || !row.querySelector('button'))"), 'administrator must have no member actions'
                await cdp.eval_js("press('Create invitation'); press('Create link')")
                await wait_until(cdp, 'invitation issued', "!!document.querySelector('.family-link')?.value")
                link_height = await cdp.eval_js("Math.round(document.querySelector('.family-link').getBoundingClientRect().height)")
                assert 44 <= link_height <= 56, f"Unexpected .family-link height: {link_height}px"
                report["inviteLinkHeightPx"] = link_height
                await cdp.eval_js("press('Copy link'); completeWrite()")
                await wait_until(cdp, 'invitation copy toast only', """document.querySelector('.copy-toast')?.textContent === 'Link copied' &&
                    !document.querySelector('.family-notice') && !!document.querySelector('.family-link')?.value""")
                await cdp.eval_js("press('Done')")
                await wait_until(cdp, 'active invite in metadata only', "!document.querySelector('.family-link') && !!document.querySelector('.family-cancel-invite:enabled') && visible(document.querySelector('.family-cancel-invite'))")
                await cdp.eval_js("press('Cancel invitation'); press('Confirm cancellation')")
                await wait_until(cdp, 'cancelled invite in history', "document.querySelector('.family-invite')?.textContent.includes('Cancelled') && !document.querySelector('.family-cancel-invite')")
                assert await cdp.eval_js("document.querySelector('.copy-toast')?.textContent === 'Done.' && !document.querySelector('.family-notice')"), 'expected toast Done. with no inline .family-notice'
                await wait_until(cdp, 'family done toast auto-dismissed', "!document.querySelector('.copy-toast').textContent", timeout_sec=5)
                report["familyCancelInvitation"] = True
                # This server is a fresh, in-memory fixture, with exactly one ordinary test member.
                assert await cdp.eval_js("document.querySelectorAll('.family-remove').length === 1")
                for action, expected in [('Suspend', 'Restore access'), ('Restore access', 'Suspend')]:
                    assert await cdp.eval_js(f"document.querySelector('.family-toggle').textContent === '{action}'")
                    await cdp.eval_js("document.querySelector('.family-toggle').click()")
                    assert await cdp.eval_js("!document.querySelector('.family-dialog input')")
                    await cdp.eval_js("document.querySelector('.family-confirm-toggle').click()")
                    await wait_until(cdp, 'confirmed access state', f"document.querySelector('.family-toggle:enabled')?.textContent === '{expected}'")
                await cdp.eval_js("""(() => {
                    const button = document.querySelector('.family-remove');
                    const name = button.closest('article').querySelector('h3').textContent;
                    button.click(); fillField('.family-dialog input[type=text]', name);
                    supplyCurrent('.family-dialog input[type=password]');
                    document.querySelector('.family-confirm-delete').click();
                })()""")
                await wait_until(cdp, 'synthetic member removed', "!document.querySelector('.family-remove') && !!document.querySelector('.family-refresh:enabled') && !!document.querySelector('.family-member')")
                report["familyMemberLifecycle"] = True
                await cdp.eval_js("document.querySelector('.family-close').click()")
                await cdp.eval_js("press('Back')")
                await cdp.eval_js("press('Profile'); press('Account'); press('Change master password')")
                await wait_until(cdp, 'password fields', "document.querySelectorAll('.access-panel input[type=password]').length === 3")
                await check_access_layout(cdp)
                await cdp.eval_js("""(() => {
                    const fields = document.querySelectorAll('.access-panel input');
                    supplyCurrent('.access-panel input');
                    fields[1].value = fields[2].value = nextFixtureValue();
                    press('Change password');
                })()""")
                await wait_until(cdp, 'confirmed password change', "document.querySelector('.access-panel')?.textContent.includes('Master password changed.')")
                assert await cdp.eval_js("document.querySelectorAll('.access-panel button').length === 1 && !document.querySelector('.access-panel input') && !document.querySelector('.access-panel').textContent.includes('Quick unlock was disabled')")
                await cdp.eval_js("press('Go to vault'); press('Lock')")
                await wait_until(cdp, 'locked after change', "testState.mode === 'Locked' && visible(document.querySelector('[name=master]'))")
                await cdp.eval_js("window.fixtureRefused=false; unlockFixture()")
                await wait_until(cdp, 'old value refused', "testState.mode === 'Locked' && window.fixtureRefused === true")
                await cdp.eval_js("delete window.loginFixture; delete window.unlockFixture; delete window.supplyCurrent; window.beforeRestart=true")
                await cdp.send('Page.reload', {'ignoreCache': False})
                await wait_until(cdp, 'locked after worker restart', "!window.beforeRestart && window.testState?.mode === 'Locked' && visible(document.querySelector('[name=master]'))")
                await cdp.eval_js("fillField('[name=master]',nextFixtureValue()); press('Unlock')")
                await wait_until(cdp, 'new value and retained draft after restart', "testState.mode === 'Unlocked' && testState.drafts === 1 && document.querySelectorAll('.entry-row').length === 1")
                report["passwordChangeAndRestart"] = True
                # B26: switch only this in-memory server to a second shell/worker generation.
                await cdp.eval_js("press('Profile'); press('About'); press('Check for updates')")
                await wait_until(cdp, 'build matches running page', "!!document.querySelector('.about-panel[data-update=current]')")
                assert await cdp.eval_js("""(async () => {
                    const build = document.querySelector('meta[name=pwdmngr-build]').content;
                    if (!document.querySelector('.about-version').textContent.includes(build)) return false;
                    const reply = await fetch('/__e2e/next-build', {method:'POST'});
                    return reply.ok;
                })()""")
                # Return to vault home and simulate reconnect; background watcher must surface the update automatically.
                await cdp.eval_js("""(() => {
                    press('Close');
                    document.querySelector('.shell-bar [data-icon=back]').click();
                    window.dispatchEvent(new Event('offline'));
                    window.dispatchEvent(new Event('online'));
                })()""")
                await wait_until(
                    cdp,
                    'automatic update banner on vault home',
                    "visible(document.querySelector('.update-banner .update-open')) && document.querySelector('.shell-bar button[data-attention=true]') !== null",
                    timeout_sec=25,
                )
                assert await cdp.eval_js("testState.mode === 'Unlocked' && !document.querySelector('meta[name=pwdmngr-build]').content.includes('ba5eba11cafe')")
                await cdp.eval_js("document.querySelector('.update-banner .update-open').click()")
                await wait_until(cdp, 'about opened directly into ready update', "visible(document.querySelector('.about-restart'))", timeout_sec=10)
                await cdp.eval_js("press('Later')")
                await wait_until(
                    cdp,
                    'deferred update hides home banner while keeping profile attention',
                    "visible(document.querySelector('.vault-home')) && !visible(document.querySelector('.update-banner')) && document.querySelector('.shell-bar button[data-attention=true]') !== null",
                )
                await cdp.eval_js("press('Profile')")
                await wait_until(
                    cdp,
                    'profile shows waiting update hint',
                    "visible(document.querySelector('.profile-menu .about-app[data-attention=true]')) && document.querySelector('.profile-menu .about-app').textContent.includes('Update available')",
                )
                await cdp.eval_js("press('About')")
                assert await cdp.eval_js("testState.mode === 'Unlocked' && !document.querySelector('.about-version').textContent.includes('ba5eba11cafe')")
                await wait_until(cdp, 'reopen deferred update ready without re-checking', "visible(document.querySelector('.about-restart'))")
                # Hold activation after the vault worker has acknowledged locking. The old
                # document must not offer unlock while activation is still outstanding.
                await cdp.eval_js("""(() => {
                    window.oldBuildStillOpen = true;
                    const post = ServiceWorker.prototype.postMessage;
                    ServiceWorker.prototype.postMessage = function(data, ...args) {
                        if (data?.type !== 'activate-build') return post.call(this, data, ...args);
                        ServiceWorker.prototype.postMessage = post;
                        window.releaseActivation = () => post.call(this, data, ...args);
                    };
                    press('Lock and restart');
                })()""")
                await wait_until(cdp, 'locked pending activation', "typeof releaseActivation === 'function' && testState.mode === 'Locked'")
                assert await cdp.eval_js("!visible(document.querySelector('[name=master]'))"), 'unlock offered before update activation'
                await cdp.eval_js('releaseActivation()')
                await wait_until(cdp, 'new build starts locked', """!window.oldBuildStillOpen &&
                    document.querySelector('meta[name=pwdmngr-build]')?.content === 'ba5eba11cafe' &&
                    window.testState?.mode === 'Locked' && visible(document.querySelector('[name=master]')) &&
                    !visible(document.querySelector('.locked-update-banner'))""", timeout_sec=25)
                await cdp.eval_js("fillField('[name=master]',nextFixtureValue()); press('Unlock')")
                await wait_until(cdp, 'draft retained on update', "testState.mode === 'Unlocked' && testState.drafts === 1 && document.querySelectorAll('.entry-row').length === 1 && !visible(document.querySelector('.update-banner'))")
                report["updateDeferredAndRestartedLocked"] = True

                # B24: only this disposable account and a generated in-memory file; never write a file.
                await cdp.eval_js("""(() => {
                    const make = URL.createObjectURL;
                    let saved;
                    URL.createObjectURL = function(blob) { saved = blob; return make.call(URL, blob); };
                    HTMLAnchorElement.prototype.click = function() {};
                    window.chooseSyntheticBackup = () => {
                        URL.createObjectURL = make;
                        const file = document.querySelector('[data-bk=file]');
                        const transfer = new DataTransfer();
                        transfer.items.add(new File([saved], 'fixture.json', {type:'application/json'}));
                        file.files = transfer.files; file.dispatchEvent(new Event('change'));
                        saved = null; delete window.chooseSyntheticBackup;
                    };
                    press('Profile'); press('Backup & Restore'); press('Create backup'); press('With password');
                    fillField('[data-bk=file-pw]', nextFixtureValue() + 'File');
                    fillField('[data-bk=file-pw2]', nextFixtureValue() + 'File');
                    fillField('[data-bk=master-pw]', nextFixtureValue());
                    document.querySelector('[data-bk=submit-master]').click();
                })()""")
                await wait_until(cdp, 'encrypted file generated', "visible(document.querySelector('[data-bk=confirm-no]'))")
                await cdp.eval_js("document.querySelector('[data-bk=confirm-no]').click(); press('Close')")
                await wait_until(cdp, 'profile after declining confirmation', "visible(document.querySelector('.profile-menu .about-app'))")
                await cdp.eval_js("""press('Backup & Restore');
                    document.querySelector('[data-bk=open-verify]').click(); chooseSyntheticBackup()""")
                await wait_until(cdp, 'protected file recognized', "visible(document.querySelector('[data-bk=decrypt-pw]'))")
                await cdp.eval_js("fillField('[data-bk=decrypt-pw]', nextFixtureValue() + 'File'); document.querySelector('[data-bk=verify]').click()")
                await wait_until(cdp, 'verified file', "visible(document.querySelector('[data-bk=to-restore]'))")
                assert await cdp.eval_js("""(() => {
                    const field = name => document.querySelector(`[data-bk=${name}]`);
                    field('to-restore').click();
                    if (field('restore-ack').checked || !field('restore-submit').disabled || testState.drafts !== 1) return false;
                    fillField('[data-bk=restore-master-pw]', nextFixtureValue());
                    if (!field('restore-submit').disabled) return false;
                    field('restore-ack').click();
                    if (field('restore-submit').disabled) return false;
                    field('restore-submit').click(); return true;
                })()""")
                await wait_until(cdp, 'verified local replacement', "document.querySelector('[data-bk=restore-status]')?.textContent.includes('Vault restored.') && testState.drafts === 0 && !testState.pending", timeout_sec=25)
                await cdp.eval_js("press('Close')")
                await wait_until(cdp, 'profile after restore', "visible(document.querySelector('.profile-menu .about-app'))")
                await cdp.eval_js("press('Back')")
                await wait_until(cdp, 'restored list', "document.querySelectorAll('.entry-row').length === 1 && testState.mode === 'Unlocked' && testErrors === 0")
                report["encryptedBackupRestore"] = True
                await cdp.eval_js("press('Profile'); press('Account'); press('Sign out on this device')")
                await wait_until(cdp, "fixture sign out", "visible(document.querySelector('dialog[open] button.danger'))")
                await cdp.eval_js("document.querySelector('dialog[open] button.danger').click()")
                await wait_until(cdp, "fixture closed", "testState.mode === 'SignedOut' && !localStorage.getItem('pwdmngr:v1:active-profile')")
                report["firstLoadInterruptedAndRetried"] = True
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
    parser.add_argument("--screenshots", type=Path, default=None, help="Save the tag screens in both themes to this directory")
    args = parser.parse_args()
    if args.screenshots:
        global SHOTS
        SHOTS = args.screenshots
        SHOTS.mkdir(parents=True, exist_ok=True)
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
