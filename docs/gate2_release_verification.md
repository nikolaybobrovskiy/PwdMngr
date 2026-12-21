# PwdMngr — Gate 2 Pre-Production Release Verification Report

* **Date:** 2026-12-21
* **App Version:** `0.2.0-gate2`
* **Pinned AK0 Compiler:** `I:\Projects\AgentKernelLab` commit `5fb98193629f16ab8ba47d452d0e76aa57b0934a` (`AK0/0.4`)
* **Test Data Policy:** Synthetic fictional records only; zero real family credentials or vault data.

---

## 1. Automated Verification Summary

| Suite | Command | Result |
| --- | --- | --- |
| TypeScript (`web` + `worker`) | `npm --prefix web run typecheck && npm --prefix worker run typecheck` | **0 errors** |
| Full AK0 + Worker + D1 + Gate 1 & Gate 2 Suite | `npm run test:all` | **35 / 35 passed** |
| Gate 2 Offline Bilingual Card OCR Benchmark | `npm run bench:ocr` | **PASS** (100% synthetic precision, `3.15 ms` p50, `3.46 MiB` peak, `4.3 kB` gz) |
| A23 Capacity & R5 Log-Hygiene Benchmark | `npm run bench:a23` | **PASS** (D1 reads `0.255%`, writes `4.1%`, Worker p99 `< 10 ms`, `0` canary leaks) |
| Production PWA Build | `npm --prefix web run build` | **PASS** (`ClientCore.wasm` `154.7 kB` gz, `ak0_wasm_kdf.wasm` `16.4 kB` gz, `ocrWorker` `4.3 kB` gz) |
| Real Chrome PWA E2E (Dedicated Profile `I:\temp\ChromeHermes`) | `npm run test:e2e:chrome` | **PASS** (WebAuthn PRF cold offline unlock/export + `<canvas>` offline card OCR + R5 clean) |

---

## 2. Offline Bilingual Payment-Card OCR (Latin + Cyrillic)

* **Architecture:** Replaceable `CardOcrEngine` adapter (`web/src/adapters/cardOcr.ts`) behind AK0 emit/receive `RunCardOcr(op_id, epoch)` / `CancelOp(op_id)` / `AcceptCardOcrResult` / `DiscardCardOcrResult` (`ak0/client_core.ak0`, `ak0/card_ocr.ak0`).
* **Bundled Engine Footprint:** `17,990 B` raw / `4,315 B` gzip (`ocrWorker-*.js`) — **zero external CDN fetches or remote OCR calls** (100% airplane-mode functional).
* **Benchmark Results (`640×404` synthetic ISO/IEC 7810 ID-1 cards, 20 scans):**
  * **Latency:** p50 `3.15 ms`, p95 `34.54 ms`, max `34.54 ms` (`20.9 ms` on live Windows Chrome `<canvas>` Consolas font rendering).
  * **Peak Transient Working Memory:** `3.46 MiB` (pixel buffers zeroized in `finally` immediately after scan or cancel).
  * **Accuracy & Safety:**
    * Latin + Cyrillic (including `Ё`) front & back card recognition + two-side suggestion merge verified.
    * Luhn mod-10 validation in AK0; uncertain or invalid fields remain blank (`null`).
    * **A16 Active Banks Only:** Archived personal banks are never suggested by OCR (`archivedBankLeaks = 0`).
    * **Manual CVV & PIN Only:** `CardOcrSuggestion` physically omits CVV and PIN fields (`cvvPinLeaks = 0`).
    * **B12 / R7 Safety:** Locking, hiding, or cancelling immediately aborts in-flight OCR, terminates disposable workers, stops active camera tracks (`CameraSafetyGuard`), zeroizes raw pixel buffers, and drops any late OCR results via AK0 `(op_id, session_epoch)` fencing.

---

## 3. Optional Device Authentication (A14 / A15 / A13 / A27 / A42 / A43)

* **Cryptographic Binding (`ak0/crypto_format.ak0`):** Vault key is wrapped via XChaCha20-Poly1305 under HKDF-SHA256 derived from the WebAuthn PRF 32-byte secret with AAD `pwdmngr:v1:device-auth|<account_id>|<device_auth_id>|<password_version>`. Neither raw PRF output, vault key, nor OS PIN is ever stored in IndexedDB.
* **AK0 Policy Enforcement (`evaluate_device_auth_action`):**
  * **Allowed:** Offline local unlock (`Locked` mode only) and offline backup export authorization (`Unlocked` or A17 `RestoreReadOnly`).
  * **Strictly Forbidden:** Online sign-in, online restore (A12/A13), master-password change (A38), device revocation (A13), permanent member deletion (A28).
  * **Enrollment Preconditions (A14/A15):** Off by default; requires verified environment (`environmentVerified == true`), unlocked vault, fresh master-password check, explicit OS PIN disclosure acceptance, and an epoch-fenced fresh OS WebAuthn check (cancelled checks or late replies after lock never enroll).
  * **Lifecycle Compliance:** Disabling while unlocked requires no extra check (A15). Confirmed restore preserves enrollment (§3). A43 uncertain password change holds enrollment blocked without auto-unlocking and preserves it if server resolves `DefinitivelyNotCommitted` (destroying it on `Committed`). A27/A42 password changes, B8 disablement block, A20 deletion, A21 revocation, and A8/A9 sign-out all enforce exact §3 matrix behavior.

---

## 4. A6 Device & Browser Verification Matrix

| Platform | Environment | Exact Version Tested | Core PWA + Offline Restart | Offline Card OCR | WebAuthn PRF Device Auth (A14/A15) | Gate 2 Enrollment Default |
| --- | --- | --- | --- | --- | --- | --- |
| **Windows** | Chrome (Desktop / Headless CDP Virtual CTAP2.1 PRF) | `Chrome/158.0.8127.38` on Windows | **Verified** (`test:e2e:chrome`) | **Verified** (`20.9 ms` canvas PNG) | **Verified** (cold offline unlock + offline export + zero-prompt disable) | Allowed when platform UV+PRF probe passes |
| **Windows** | Edge | *Pending physical Edge pass* | Expected parity (Chromium) | Expected parity | *Verify Windows Hello offline restart on target device* | Allowed when platform UV+PRF probe passes |
| **Android** | Chrome & Installed PWA | *Pending physical Android pass* | *Verify weakest-phone airplane mode* | *Benchmark weakest phone RAM/latency* | *Verify Android Biometric + PRF offline restart* | Allowed when platform UV+PRF probe passes |
| **macOS** | Chrome | *Pending physical macOS pass* | Expected parity (Chromium) | Expected parity | *Verify Touch ID + PRF offline restart* | Allowed when platform UV+PRF probe passes |
| **macOS** | Safari | *Pending physical macOS pass* | *Verify Safari Web Worker + IDB* | *Verify Safari canvas/camera* | *Verify Safari PRF offline restart* | **Disabled (fail-closed) until verified** |
| **iPhone / iPad** | Safari & Installed Home Screen PWA | *Pending physical iOS/iPadOS pass* | *Verify disposable KDF 32–64 MiB memory reclaim* | *Verify iOS camera stop on app switch* | *Verify Home Screen PWA PRF offline restart* | **Disabled (fail-closed) until verified** |

> **Fail-Closed Safety:** `classifyA6Platform` in `web/src/adapters/deviceAuth.ts` explicitly sets `gate2PrfVerified = false` on unverified platforms (including iOS/macOS Safari Home Screen PWAs) so optional device authentication stays hidden until verified on physical hardware; master-password unlock always works everywhere.

---

## 5. Backup Backward-Compatibility, Rollback Rehearsal & Security Sign-Off (B6, R4, R5)

* **Backup Backward Compatibility (B6):** Verified offline validation of current encrypted v1, plaintext v1, and legacy v0 (`format_version: 0`) backup files, plus non-mutating rejection (`unsupported_future_version`) of future `format_version: 2` files.
* **App Upgrade & Rollback Rehearsal (R4):** Verified `MIN_SYNC_VERSION = "2"` pauses sync on a rolled-back v1 client while preserving full local unlock, reading, editing, unfinished drafts, outbox ops, and offline backup export/validation; upgrading back to v2 checks vault generation first and either syncs preserved edits (same generation) or cleanly wipes stale prior-generation data without replay (newer generation).
* **Log & Diagnostics Privacy Review (R5 / B3 / R11):**
  * Distinctive canary secrets, master passwords, entry titles, entry IDs, account IDs, and device IDs verified absent (`0` leaks) across **612** A23 Worker logs, **10** live Chrome E2E Worker logs, and the local-only Diagnostics UI panel.
  * Zero third-party analytics, zero externally hosted scripts, zero automatic diagnostic uploads, and zero retained/uploaded card images.
* **Pre-Production Hardware Gate Before Admitting Real Family Data:** Run the synthetic-data smoke checklist on physical Windows Edge, macOS Safari/Chrome, Android Chrome PWA (weakest family phone in airplane mode), and iPhone/iPad installed Home Screen PWA (verifying disposable Argon2id KDF memory reclaim and iOS camera stop on app switch) before enabling production Cloudflare Worker deployment for real accounts.
