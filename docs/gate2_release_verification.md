# PwdMngr — Gate 2 Pre-Production Release Verification Report

* **Date:** 2026-12-21
* **App Version:** `0.2.0-gate2`
* **Pinned AK0 Compiler:** `I:\Projects\AgentKernelLab` commit `5fb98193629f16ab8ba47d452d0e76aa57b0934a` (`AK0/0.4`)
* **Cloudflare Staging D1:** `pwdmngr-staging-db` (`154685b3-77b4-44d6-be50-e87d479755a6`, schema `0001_init.sql` applied remotely on account `55c8a1be9de8059bfcb30676fc8ca21c`)
* **Live Staging URL:** `https://pwdmngr-staging.nikolay-bobrovskiy.workers.dev` *(deployed & verified live on Cloudflare Workers + remote D1)*
* **Test Data Policy:** Synthetic fictional records only; zero real family credentials or vault data.

---

## 1. Automated Verification Summary

| Suite | Command | Result |
| --- | --- | --- |
| TypeScript (`web` + `worker`) | `npm --prefix web run typecheck && npm --prefix worker run typecheck` | **0 errors** |
| Full AK0 + Worker + D1 + Gate 1 & Gate 2 Suite | `npm run test:all` | **35 / 35 passed** |
| Gate 2 Offline Bilingual Card OCR Benchmark | `npm run bench:ocr` | **PASS** (100% synthetic precision, `3.36 ms` p50, `3.46 MiB` peak, `4.3 kB` gz) |
| A23 Capacity & R5 Log-Hygiene Benchmark | `npm run bench:a23` | **PASS** (D1 reads `0.255%`, writes `4.1%`, Worker p99 `5.69 ms`, `0` canary leaks across 612 logs) |
| Production PWA Build + SW Precache Injection | `npm --prefix web run build` | **PASS** (`12` precached offline assets incl. `ClientCore.wasm` `154.7 kB` gz, `ak0_wasm_kdf.wasm` `16.4 kB` gz, `ocrWorker` `4.3 kB` gz, icons) |
| **Live Cloudflare Staging** Smoke (`pwdmngr-staging.nikolay-bobrovskiy.workers.dev`) | `npm run smoke:staging -- https://pwdmngr-staging.nikolay-bobrovskiy.workers.dev` | **PASS** (`WorkerCore.wasm` `2f88171a3888`, strict CSP + `_headers`, SW precache, two-device sync + A17/A22 cancel + gen 2 restore on real Cloudflare D1) |
| Real **Windows Chrome** E2E on **Live Cloudflare Staging** (`I:\temp\ChromeHermes`) | `python tests/pwa_e2e_chrome.py --browser chrome --url https://pwdmngr-staging.nikolay-bobrovskiy.workers.dev` | **PASS** (`Chrome/158.0.8127.38`, `Argon2id 38 ms`, OCR `23 ms`, true CDP Airplane Mode SW cold reload + WebAuthn PRF offline unlock/export) |
| Real **Windows Edge** E2E on **Live Cloudflare Staging** (isolated temp profile) | `python tests/pwa_e2e_chrome.py --browser edge --url https://pwdmngr-staging.nikolay-bobrovskiy.workers.dev` | **PASS** (`Edg/159.0.4402.72`, `Argon2id 40 ms`, OCR `22 ms`, true CDP Airplane Mode SW cold reload + WebAuthn PRF offline unlock/export) |

---

## 2. Offline Bilingual Payment-Card OCR (Latin + Cyrillic)

* **Architecture:** Replaceable `CardOcrEngine` adapter (`web/src/adapters/cardOcr.ts`) behind AK0 emit/receive `RunCardOcr(op_id, epoch)` / `CancelOp(op_id)` / `AcceptCardOcrResult` / `DiscardCardOcrResult` (`ak0/client_core.ak0`, `ak0/card_ocr.ak0`).
* **Bundled Engine Footprint:** `17,990 B` raw / `4,315 B` gzip (`ocrWorker-*.js`), precached inside Service Worker Cache Storage on first load — **zero external CDN fetches or remote OCR calls** (100% airplane-mode functional).
* **Measured Results (`640×404` synthetic cards):**
  * **Node benchmark (20 scans):** p50 `3.36 ms`, p95/max `18.06 ms`, peak working memory `3.46 MiB`.
  * **Real Browser `<canvas>` PNG scans:** `20.1 ms` on Windows Chrome 158, `22.2 ms` on Windows Edge 159.
  * **Safety:** Luhn mod-10 validation in AK0, A16 active-only bank matching (`archivedBankLeaks = 0`), CVV/PIN physically omitted from `CardOcrSuggestion` (`cvvPinLeaks = 0`), 100% RGBA pixel buffer zeroization in `finally`, and B12/R7 cancellation + epoch fencing on lock/hide.

---

## 3. Optional Device Authentication (A14 / A15 / A13 / A27 / A42 / A43)

* **Cryptographic Binding (`ak0/crypto_format.ak0`):** Vault key wrapped via XChaCha20-Poly1305 under HKDF-SHA256 derived from the WebAuthn PRF 32-byte secret with AAD `pwdmngr:v1:device-auth|<account_id>|<device_auth_id>|<password_version>`.
* **AK0 Policy Enforcement (`evaluate_device_auth_action`):** Allowed strictly for offline local unlock (`Locked` mode) and offline backup export (`Unlocked` / A17 `RestoreReadOnly`); strictly forbidden for online sign-in, online restore, master-password change, device revocation, and permanent member deletion.
* **Verified Real-Browser Cold Airplane Mode Flows:** Both Windows Chrome `158.0.8127.38` and Windows Edge `159.0.4402.72` verified CTAP2.1 WebAuthn PRF enrollment → Lock → CDP `Network.emulateNetworkConditions(offline=true)` cold reload from Service Worker Cache → Offline PRF Unlock → IndexedDB decryption → Offline PRF Backup Export → zero-prompt Disable.

---

## 4. A6 Device & Browser Verification Matrix

| Platform | Environment | Exact Version Tested | Core PWA + Airplane Mode SW Launch | Offline Card OCR | WebAuthn PRF Device Auth (A14/A15) | Gate 2 Enrollment Default |
| --- | --- | --- | --- | --- | --- | --- |
| **Windows** | Chrome (Desktop / Headless CDP Virtual CTAP2.1 PRF on **Live Cloudflare Staging**) | `Chrome/158.0.8127.38` | **Verified** (`12` SW cached assets, HTTPS offline reload PASS) | **Verified** (`23 ms` canvas PNG) | **Verified** (cold Airplane Mode unlock + export + disable) | Allowed when platform UV+PRF probe passes |
| **Windows** | Chrome · Google Password Manager | Native check pending | Not established for this provider | — | Prior recording shows the creation dialog and a generic error, not a confirmed PRF result. | User opt-in; requires usable PRF and a committed local enrollment |
| **Windows** | Chrome · Windows Hello | Native check pending | Not established for this provider | — | Platform availability alone is not PRF verification. | Same checks; do not infer provider from the user agent |
| **Windows** | Edge (Desktop / Headless CDP Virtual CTAP2.1 PRF on **Live Cloudflare Staging**) | `Edg/159.0.4402.72` | **Verified** (`12` SW cached assets, HTTPS offline reload PASS) | **Verified** (`22 ms` canvas PNG) | **Verified** (cold Airplane Mode unlock + export + disable) | Allowed when platform UV+PRF probe passes |
| **Android** | Chrome & Installed PWA | *Pending physical Android pass* | *Test via staging HTTPS URL in Airplane Mode* | *Benchmark weakest phone RAM/latency* | *Verify Android Biometric + PRF offline restart* | Allowed when platform UV+PRF probe passes |
| **macOS** | Chrome | *Pending physical macOS pass* | *Test via staging HTTPS URL* | *Verify canvas/camera* | *Verify Touch ID + PRF offline restart* | Allowed when platform UV+PRF probe passes |
| **macOS** | Safari | *Pending physical macOS pass* | *Verify Safari Web Worker + IDB* | *Verify Safari canvas/camera* | *Verify Safari PRF offline restart* | **Disabled (fail-closed) until verified** |
| **iPhone** | Home Screen PWA, staging | `846d6b1bef4b`, iOS version not reported | User confirmed offline restart; memory checks pending | Pending | User confirmed Face ID and a matching test-passkey PRF after offline restart (2026-12-23). Real vault enrollment/unlock and export still need device checks. | Opt-in on staging for iPhone Home Screen (iOS 18+); requires platform verification and actual PRF output |
| **iPhone / iPad** | Browser tabs and iPad Home Screen | *Pending physical pass* | *Pending* | *Pending* | *Pending* | **Disabled until separately verified** |

> **Scope:** The iPhone exception applies only to the staging origin and its localhost test fixture. It does not import diagnostic data or enable access automatically. The normal fresh master password, passcode disclosure and separate OS passkey are required. A negative PRF hint blocks setup. A missing hint permits an attempt, not success. Master-password unlock remains available. Do not enable Bootstrap or change bindings when updating the existing staging deployment.

For each native Windows provider use a separate synthetic test, select the intended provider **in Chrome's own dialog**, and record only the provider chosen and the local step/error labels. If it is not offered, mark it unavailable for this run. A second check of the same passkey is expected when creation lacks PRF output and support was not explicitly denied. A matching repeat tests that provider in the current document only. Verify durable enrollment and offline restart separately on a disposable vault; never clear a user's browser data to switch providers.

---

## 5. Live Cloudflare Staging Deployment & Physical Device Checklist

1. **Authenticate Wrangler locally (one-time browser OAuth):**
   ```powershell
   npx --prefix worker wrangler login
   ```
2. **Set a random staging HMAC secret & deploy `pwdmngr-staging` (`ALLOW_TEST_BOOTSTRAP="true"`, synthetic data ONLY):**
   ```powershell
   Push-Location worker
   npx wrangler secret put TICKET_HMAC_KEY --env staging
   npx wrangler deploy --env staging
   Pop-Location
   ```
   > **Public URL Notice:** `https://pwdmngr-staging.nikolay-bobrovskiy.workers.dev` is public by default unless placed behind Cloudflare Access. Use synthetic test data only; never enter real family credentials on staging.
3. **Verify live staging Worker + D1 + Chrome + Edge automatically:**
   ```powershell
   npm run smoke:staging -- https://pwdmngr-staging.nikolay-bobrovskiy.workers.dev
   python tests/pwa_e2e_chrome.py --browser chrome --url https://pwdmngr-staging.nikolay-bobrovskiy.workers.dev
   python tests/pwa_e2e_chrome.py --browser edge --url https://pwdmngr-staging.nikolay-bobrovskiy.workers.dev
   ```
4. **Physical-device synthetic checklist (iPhone/iPad Home Screen PWA, Android Chrome PWA, macOS Safari/Chrome):**
   * Open the HTTPS staging URL, install to Home Screen / Install App, verify icons (`icon-192.png`/`icon-512.png`) and standalone window.
   * Tap **Bootstrap Synthetic Account** (or expand **Online Sign-In / Invite Register** to join the same synthetic vault across two devices) and **Unlock**; record Argon2id timing and verify iOS memory stays stable after disposable KDF drop.
   * Enable **Airplane Mode**, force-close and relaunch the installed PWA, verify offline unlock, search, card photo/camera scan (verifying camera stops immediately on app switch), and encrypted backup export/validation.
   * Reconnect and verify two-device delta sync and privacy-safe Diagnostics (zero secrets).
