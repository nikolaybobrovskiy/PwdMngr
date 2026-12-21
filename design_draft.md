# PwdMngr — private offline vaults for a family

* **Author:** Nikolay Bobrovskiy with Hermes / Antigravity
* **Status:** Revised Draft — Overview & Goals approved; Technical Architecture and Decisions revised to close [Stage 5 Zoom Out Review](./zoom_out_report.md) (#1–#8). Pre-revision snapshot preserved at [reviews/pre-zoom-out/design_draft.md](./reviews/pre-zoom-out/design_draft.md).
* **Date:** 2026-12-20
* **Scope:** [Approved first-release brief](./concepts_brief.md), including decisions made after the second review.
* **Companion Plan:** [Phased AK0 & PwdMngr Implementation Plan](./implementation_plan.md)

## Overview

PwdMngr is an installable web app for phones and computers. Each family member has a separate vault. Once a device has downloaded the vault, its owner can unlock it, find a login, copy a password and save a change without a connection. Saved changes sync automatically when the vault is unlocked, connected and authorized. Neither other family members nor the account administrator get access to the contents.

The project requires AK0 and production hosting within Cloudflare’s free tier. CalCalc and FrangipaniMenu are references for offline use and hosting, not evidence that the vault will work within those constraints. The family trusts the project owner as the sole publisher of the software that runs on unlocked devices.

## The Problem

A phone can upload an old offline edit after a newer computer edit. Upload order alone would discard the newer password. Use the client’s UTC save time instead. An inaccurate device clock can still make the wrong edit win. A local save is not proof that the change won on the server.

Restoring a backup means something different. The user has chosen the exact contents that should replace the vault. A phone that reconnects later must not put discarded records back. The cost is permanent loss of any work outside the backup. The app must explain that cost before replacement and must not discard local work merely because a restore request timed out.

Privacy also limits recovery. If someone forgets their master password and has no unlocked device, an administrator can offer a new account, not unlock the old one. A usable independent backup is then the only way to recover the records.

## Goals

### Everyday use

- Support website logins, payment cards, passwords, codes, passports, Secure notes and Simple notes, with the fields in the [brief](./concepts_brief.md#goals-vs-non-goals). Keep the personal bank list with the vault.
- After unlock, search locally as the user types, filter by type and offer favorites and recent entries. Find cards by their last four digits. Search Simple note text but only Secure note titles. Never search passwords, PINs, CVVs or code values. Let users copy a field without revealing it or open a saved website directly.
- Generate passwords locally with adjustable length, independent lowercase, uppercase, digit and symbol controls, lookalike exclusion, a five-part strength display and Generate, Use and Cancel actions.
- Read either side of a card offline from the camera or a selected photo. Suggest Latin or Cyrillic cardholder and bank details, card number and expiration when recognized. Leave uncertain fields blank. Let the user correct suggestions and save explicitly. Keep CVV and PIN manual. Do not upload or retain card images.
- Offer English and Russian offline, including errors and dates. Follow the device language and theme by default, with local overrides for language and Light or Dark appearance. Changing language must not change user text or backup contents.

### Privacy and control

- Enroll each person by expiring, single-use invitation. Allow a new device to sign in online with the username and master password without the old device. Encrypt vault contents on the device. Never store the master password. Keep client diagnostics local and vault contents out of logs.
- Hide sensitive content and stop the camera as soon as the user leaves. Before timeout, resume the same screen with edits intact, secrets masked and the camera stopped. Accept a selected photo only if the vault stayed unlocked. Support manual lock and configurable timeouts, initially five minutes idle or one minute away. On lock, preserve ordinary edits as encrypted local drafts but discard temporary images and unconfirmed scan results. Offer device authentication only where verified.
- Change the master password online only. Other devices lock immediately on confirmed notice and require online sign-in with the new password before any vault access. Preserve pending work. A disconnected device may still unlock its existing copy with the old password until notified.
- Distinguish the following actions. An offline device cannot act on a notice it has not received. A connection error or expired session is never proof that data should be erased.

| Action | Immediate service effect | Device behavior on confirmed notice |
| --- | --- | --- |
| Revoke one device | Block that device’s sync. | Wipe that account’s local data, including pending work and keys. Require fresh online sign-in and download before use or export. |
| Temporarily disable an account | Block sign-in and sync across the account. | Lock and disable local unlock, preserving encrypted data. Require fresh online sign-in after reactivation. |
| Permanently delete an account | Require the administrator’s own master password, typed target username and explicit confirmation of irreversible loss (A28). Then invalidate authorizations and remove the account and vault from the active database. | Wipe that account’s data on every notified device. Independent exports remain untouched. Reusing the username creates a separate identity. |

### Sync and recovery

- Sync entries independently. The last edit wins per entry; deletion always wins within a vault generation. Do not prompt the user to choose a version or keep losing edits.
- Export a complete snapshot of the saved data known to this device, including unsynced changes and the bank list. Exclude drafts, sign-in state, device permissions and upload queues. Explain that another device may have newer changes. Offer JSON encrypted with a password chosen for that export, or plaintext with an explicit warning.
- Remind users in the app after seven days if saved changes remain uncovered. Start with the first save if there is no backup. Count an export only when the user confirms the file was saved. A backup elsewhere clears a reminder only if that snapshot covers the changes. Allow a one-week snooze.
- Allow offline export and validation. Require an unlocked vault and a connection to restore. On confirmed success, replace only the selected vault. Every device discards prior drafts and pending work when it learns of replacement. Never replay old uploads. Preserve existing data on failure or while the outcome is uncertain. Treat restored data as covered, reset snooze and start a fresh reminder cycle from restore, keeping the file creation date separate.
- Import all previously released backup formats. If sync requires an app update, keep local unlock, reading, editing and export available. Preserve drafts and pending edits through the update, then check for replacement before resuming sync.

## Non-Goals

- No in-place emergency vault key rotation in the first release. Use new-account migration (A39).
- No shared items, administrator access to secrets, public registration, external identity provider, email recovery or server reset of a forgotten master password.
- No automatic merging of competing fields, permanent edit history, or merging a backup with existing data. No recovery copy of work intentionally discarded by a confirmed restore or wipe.
- No promise of erasing a disconnected device or recalling independently exported files.
- No browser extension, autofill, remote card recognition, third-party analytics, advertising, externally hosted executable scripts or automatic diagnostic uploads.
- Tags and custom fields are not first-release requirements.

---

## Technical Architecture — Core Models

These six sections define the end-to-end mechanics shared across all architecture decisions (A1–A43).

### 1. Runtime Boundary & Responsibility Segregation (A1–A3)

Both the client PWA and the Cloudflare Worker run **synchronous AK0 WebAssembly (`profile data`)** behind a thin, stateless TypeScript host adapter using an **emit/receive** event-and-effect boundary. AK0 does **not** add native `async`/`await`.

| Responsibility | Owner | Execution Model |
| --- | --- | --- |
| Vault rules, validation, A5 conflict ordering, state transitions, sync planning | **AK0 (`profile data` → `wasm32`)** | Synchronous transitions: `(State, Event) -> (NextState, List<HostEffect>)` (client) and bounded `plan -> D1 batch -> decide` (Worker) |
| Vault & backup serialization, per-entry encrypt/decrypt, password generation | **AK0 (`wasm32`)** | Synchronous inside a dedicated **Web Worker** (never blocks UI thread) |
| Key derivation, vault-key wrapping, key lifecycle & zeroization | **AK0 (`wasm32`)** | Memory-hard KDF (Argon2id) runs in a **short-lived disposable WASM instance** emitted via `RunKdf` so iOS reclaims WASM linear memory immediately |
| Unlocked in-memory search index & filtering | **AK0 (`wasm32`)** | Held inside WASM linear memory while unlocked; cleared and zeroized on lock |
| Cryptographic primitives | **Audited RustCrypto crates linked into AK0’s `wasm32` target** | XChaCha20-Poly1305 (AEAD, 192-bit random nonces, constant-time ARX in WASM), HKDF-SHA256, Argon2id, SHA-256, `zeroize`; never hand-rolled in `.ak0` |
| Secure randomness | **Platform CSPRNG via synchronous WASM import** | Calls `crypto.getRandomValues` synchronously (supported in browsers, Web Workers, and Cloudflare Workers) |
| Device authentication prompt & OS-gated credential handle (A14/A15) | **TypeScript adapter (Main Thread)** | Async WebAuthn / OS platform check; returns raw assertion/PRF or error to AK0, which enforces policy |
| Persistent storage: IndexedDB (client) & D1 transactional batches (Worker) | **TypeScript adapter** | Async mechanical execution of AK0-planned transactions; never chooses business transitions |
| Network (`fetch`), timers, visibility, cross-tab lock, file picker, clipboard, camera & offline OCR | **TypeScript adapter** | Async effects returning raw outcomes/errors with `(op_id, session_epoch)` |
| UI rendering, theme CSS & localized text presentation | **TypeScript (Main Thread)** | Receives minimal masked/unmasked view models from the Web Worker |

**Non-reentrancy & cancellation:** The host must never call back into AK0 synchronously while dispatching emitted effects; incoming results are queued for the next turn. Every in-flight effect carries an AK0-assigned `op_id` and `session_epoch`. To cancel, AK0 updates its state immediately (clearing the active op or bumping `session_epoch`) and emits `CancelOp(op_id)`:
- **Physical abort in TS:** `AbortController.abort()` for `fetch`, `IDBTransaction.abort()` or stopping `IDBCursor` for IndexedDB, `worker.terminate()` for a disposable KDF/OCR worker.
- **Logical fencing in AK0:** Stale late **read** results are dropped centrally by `(op_id, session_epoch)`; aborted or timed-out **writes** are reconciled truthfully (confirmed commit vs. confirmed abort vs. `StillUnknown` under §4).

### 2. Routine Sync Data Flow (A4, A5, A7, A10, A24)

Each `(account_id, generation)` maintains a server-assigned strictly monotonic integer `change_seq` (starting at `0`, incremented once per accepted entry/tombstone/bank mutation; untouched by duplicates or rejected ops).

1. **Local save (offline or online):**
   - UI sends `SaveEntry` (or `DeleteEntry`) to the AK0 Web Worker.
   - AK0 validates rules (A17 not read-only, A25/A26 acknowledged version check, A16 bank reference), creates a new `op_id` with client UTC `edited_at`, serializes and AEAD-encrypts the entry synchronously, and emits one `CommitIdbTx` effect.
   - TypeScript executes a single `readwrite` IndexedDB transaction on the account-scoped database (`pwdmngr.account.<account_id>`, reusing CalCalc’s account-scoped DB and atomic `transact` pattern, not CalCalc’s schema) that writes `{encrypted_entry, outbox_op(op_id, edited_at, ciphertext), delete_draft}` together. Network is never awaited inside this transaction.
   - Only after IndexedDB fires `oncomplete` does AK0 mark the save complete, update the in-memory search index, and emit `TriggerSync` (if unlocked and online).
2. **Push pending outbox:**
   - AK0 builds a bounded push batch (e.g., up to 50 ops) from the local outbox, tagged with `(generation, op_id, entry_id, op_kind, edited_at, ciphertext)`.
   - The Cloudflare Worker checks auth + `generation` and runs one `D1.batch(...)`:
     - Deduplicates by `(account_id, op_id)` (returning the stored outcome for retries without bumping `change_seq`).
     - Within the active generation, applies A5: deletion beats any edit and writes a tombstone; otherwise compares `effective_time = min(edited_at, arrived_at)`, breaking ties by later `arrived_at`.
     - Accepted writes update the entry/bank/tombstone row and assign the next `change_seq`.
   - On reply, AK0 emits one atomic IndexedDB transaction removing resolved ops (`Applied`, `Superseded`, `Deleted`) from the outbox and updating each accepted entry’s local `server_version` and `latest_saved_server_seq`. Failed/throttled/timed-out pushes leave ops in the outbox unchanged.
3. **Incremental delta pull:**
   - AK0 emits `PullChanges { generation, after_seq: local_last_seq, limit }` (e.g., 100 rows per page).
   - The Worker queries `WHERE account_id = ? AND generation = ? AND change_seq > ? ORDER BY change_seq ASC LIMIT ?` (single indexed range scan; unchanged vaults read zero entry rows when combined with the account `head_seq` check).
   - AK0 decrypts/validates the returned page, checks whether any pulled update/deletion touches an open draft (triggering A25/A26 notices without overwriting the draft), and emits one atomic IndexedDB transaction writing all received entries/tombstones/banks **and** advancing `local_last_seq = page.next_seq` together. If `has_more` is true, AK0 immediately emits the next page pull.
4. **Generation change (confirmed restore):**
   - If any status check, push, or pull returns `server_generation > local_generation`, AK0 immediately invalidates prior-generation state: emits an atomic IndexedDB wipe of prior entries, banks, drafts, outbox, and cursor, records `local_generation = server_generation` and `local_last_seq = 0`, and—only when unlocked (A10)—runs paginated pulls from `after_seq = 0` until caught up.

### 3. Authority Boundaries & Device Notice Matrix (A10, A13–A15, A20–A21, A27–A28, A42–A43)

Four distinct permissions govern every device; no workflow may conflate them:

1. **Online sign-in:** Authenticates `(username, password_auth_proof)` online → verifies account is enabled and obtains immutable `account_id`, wrapped vault key, current `password_version`, `active_generation`, fresh `device_auth_id`, sync session token, and status-check credential. Never runs offline.
2. **Offline local unlock:** Unwraps the locally stored vault key using the master password (or enrolled A14/A15 device authentication) entirely locally. Grants view, reveal, copy, search, edit, password generation, and offline backup validation. Never proves server authorization.
3. **Sync authorization:** Requires an unlocked vault **and** a valid `(account_id, device_auth_id, sync_token)` matching current `password_version`, enabled account state, and compatible sync protocol version. Grants entry push/pull, online restore, password change, and online admin actions.
4. **Status-only check:** Bound to `(account_id, device_auth_id, status_token)` and allowed **while locked** and **even after sync authorization is invalidated** (expired session, disablement, password change, revocation, or permanent account deletion). Returns *only* authoritative account/device state (`Active`, `Disabled`, `PasswordVersionChanged`, `DeviceRevoked`, `AccountDeleted`), `active_generation`, `head_seq`, `password_version`, and `min_sync_version`. Never returns or accepts vault entries.

#### Consolidated Device Action Matrix

| Condition / Authoritative Server Notice | Vault / UI State | Local Vault, Drafts & Outbox | Device Auth (A14/A15) | Required Next Step |
| --- | --- | --- | --- | --- |
| Network error, timeout, 5xx, or rate limit | Unchanged (offline works normally) | Preserve all | Keep | Retry with backoff; never infer wipe or failure |
| Expired sync token alone (status check still `Active`) | Unlocked locally; sync paused | Preserve all | Keep | Refresh/re-auth online when connected; never wipe |
| Incompatible sync protocol (`min_sync_version` higher) | Unlocked locally; sync paused with update banner | Preserve all (incl. drafts/outbox) | Keep | Update app; check generation before resuming sync |
| Confirmed vault replacement (`server_generation > local_generation`) | Keep lock state; discard stale unlocked view | **Wipe prior-generation entries, drafts, outbox, cursor** | Keep | Download new generation once unlocked (A10) |
| Uncertain restore outcome (A17) | Unlocked **read-only** (view/search/copy/export OK; edits/sync/restore blocked) | Preserve all | Keep | Reconnect → resolve original `op_id` (§4) |
| Uncertain master-password change (A43) | **Lock immediately** across restarts; block unlock & export | Preserve all | Hold blocked until resolved | Reconnect → resolve original `op_id` (§4) |
| Confirmed newer `password_version` on other device (A42) | **Lock immediately** across restarts; stop sync | Preserve encrypted vault, drafts, outbox | **Reset / remove enrollment** | Online sign-in with new master password |
| Confirmed temporary account disablement (B8) | **Lock immediately**; block offline unlock & sync | Preserve encrypted vault, drafts, outbox | **Disable / block** | Wait for reactivation → fresh online sign-in |
| Confirmed single-device revocation (A21) | **Lock immediately** | **Wipe entire local account data, keys, drafts, outbox** | **Remove enrollment** | Fresh online sign-in (issues new `device_auth_id`) & download |
| Confirmed permanent account deletion (A20) | **Lock immediately** | **Wipe entire local account data, keys, drafts, outbox** | **Remove enrollment** | None (old identity permanently gone; independent exports untouched) |

#### Fresh Re-Verification Summary (A13, A15, A28, A35)

| Action | Master Password | Device Auth (A14/A15) | Extra Check | Online Required? |
| --- | --- | --- | --- | --- |
| View, reveal, copy, edit, generate password, validate backup | Unlocked vault enough | — | Backup file password for encrypted validation | No |
| Export backup (encrypted or plaintext) | Fresh check **or** → | Fresh OS check (if enrolled) | Plaintext warning; A41 double-entry file password for encrypted | No |
| Enable device authentication (A15) | Fresh check **and** → | Fresh OS check | OS PIN risk disclosure (A14) | No |
| Disable device authentication (A15) | Unlocked vault enough | — | — | No |
| Restore backup (A12/A13), change master password (A38), revoke another device (A13) | Fresh target-account password required | **Not allowed** | Restore loss warning + A18 revision check | Yes |
| Issue ordinary member invitation (A35) | Unlocked admin session enough | — | Server verifies current admin role | Yes |
| Permanently delete member account (A28) | Fresh **admin’s own** master password | **Not allowed** | Typed target username + irreversible-loss confirmation; A29/A32 checks | Yes |

### 4. Operation Outcome Contract & Retention Policy (A12, A17–A18, A22, A27, A38, A43)

Both **vault restore** and **master-password change** share one tri-state server outcome contract keyed by an account-scoped `op_id`:

- **`Committed`** — the server atomically applied the operation.
- **`DefinitivelyNotCommitted`** — the server guarantees this `op_id` did not take effect and can never take effect later.
- **`StillUnknown`** — transport failure, timeout, or unauthenticated check; never treated as failure or success.

The product behaviors while `StillUnknown` stay intentionally separate: uncertain restore allows **read-only unlocked access** (A17); uncertain master-password change **locks immediately** (A43).

**Bounded D1 retention without trapping returning devices:**
1. The single account row permanently stores `active_restore_op_id` and `last_pw_change_op_id` (**O(1) space**, never pruned).
2. Because both restore (A12) and master-password change (A38) are online-only, each begins by obtaining a server-signed `op_ticket = { account_id, op_id, op_kind, base_generation, base_content_revision, base_password_version, expires_at }` (e.g., 24-hour validity). If ticket issuance itself fails before submission, no mutation occurred and neither A17 nor A43 is triggered. Once issued, the server unconditionally rejects any staging, activation, or commit attempt once `server_now > ticket.expires_at`.
3. Explicit operation-outcome / cancellation rows in `operation_outcomes` are retained for a bounded TTL (e.g., 30 days after resolution or `expires_at`), then deleted by periodic cleanup alongside any abandoned staged restore rows.
4. When a device calls `/ops/resolve` presenting its `op_ticket`:
   - If an `operation_outcomes` row exists → return its recorded outcome (`Committed` or `DefinitivelyNotCommitted`).
   - Else if `ticket.op_id` equals `account.active_restore_op_id` (restore) or `account.last_pw_change_op_id` (password change) → return `Committed`.
   - Else if `account.active_generation > ticket.base_generation` (restore) or `account.password_version > ticket.base_password_version` (password change) → return `Superseded` (apply replacement A12 or password-change lock A42).
   - Else if `server_now > ticket.expires_at` → return `DefinitivelyNotCommitted` (hard server expiry guarantees the ticket can never commit late, even if the first submit never reached the server).
   - Else (within validity window, not yet seen or only partially staged) → atomically insert a permanent `Cancelled` row for `ticket.op_id` (preventing any late/delayed request from starting or activating it under A22), clean up its staged rows, and return `DefinitivelyNotCommitted`.

### 5. Backup Reminder & Cross-Device Coverage Model (B5, R8, A12)

Reminders never require a second edit history. Coverage uses one small account-level server record plus a local export watermark:

- **Account-level synced metadata (O(1) per account):**
  - `last_confirmed_backup = { generation, covered_server_seq, confirmed_at, backup_created_at }`
  - `last_restore = { generation, restored_at, source_backup_created_at }`
- **At export creation time** (before the user downloads/saves the file), AK0 freezes `export_watermark = { generation, exported_server_seq: local_last_seq, included_outbox_max_seq }`.
- **When the user confirms the file was saved:**
  - Locally record `local_confirmed_export = export_watermark` (clearing the reminder on *this* device for local unsynced changes already inside that file, until a newer local save occurs).
  - Sync `{ generation, covered_server_seq: export_watermark.exported_server_seq, confirmed_at, backup_created_at }` to the server, advancing `covered_server_seq` monotonically within the same generation and ignoring prior generations.
- **Coverage predicate on any device (conservative when unknown):**
  Let `local_latest_saved_server_seq` be the highest server `change_seq` among saved entries known to this device (`0` immediately after a confirmed restore, before any new edit). A device’s current saved data is **covered** iff `generation` matches **and** either:
  1. **Covered by synced account backup or restore:** `local_outbox_is_empty` **and** `local_latest_saved_server_seq <= max(server.covered_server_seq, restore_baseline_seq)` (a confirmed restore sets `restore_baseline_seq = 0` for the new generation so restored data starts covered until any later edit arrives), **or**
  2. **Covered by this device’s own confirmed local export:** `local_confirmed_export.generation == local_generation` **and** `local_latest_saved_server_seq <= local_confirmed_export.exported_server_seq` **and** `local_outbox_max_seq <= local_confirmed_export.included_outbox_max_seq`. *(Deliberately conservative: once previously offline-exported edits later sync and receive new server sequence numbers that could interleave with other devices’ edits, coverage stays unverified until a fresh synced backup is confirmed.)*
- **Worked case (laptop export racing phone offline edit):**
  1. Laptop is synced through `change_seq = 10` and exports a backup → AK0 freezes `exported_server_seq = 10`.
  2. Phone has an unsynced offline edit, reconnects, and pushes it **before** laptop clicks "File saved" → server assigns `change_seq = 11` (`phone.local_latest_saved_server_seq = 11`).
  3. Laptop confirms saving the file → server records `covered_server_seq = 10` (frozen at export time, never `11`).
  4. Phone checks coverage: `11 > 10` → **not covered; phone keeps its reminder.**

### 6. Feasibility Gates & Release Sequencing (A6, A23, B11, R6, R9)

Work is ordered around the riskiest unproven assumptions first. Each gate defines explicit stop/redirect criteria before expanding scope (these are sequencing gates, not scope cuts):

- **Gate 0 — AK0 WASM + Crypto + Cloudflare Free-Tier Proof (Synthetic Data Only):**
  - Implement AK0 `profile data` → `wasm32` + TypeScript bindings and linked RustCrypto/CSPRNG intrinsics; run in a browser Web Worker with a disposable Argon2id WASM instance.
  - Deploy a minimal thin TS Cloudflare Worker + D1 with two-device offline save, incremental delta pull, and interrupted restore/cancellation using synthetic records.
  - Exercise on the real Cloudflare host and an installed phone PWA (iOS Safari + Android Chrome). Measure D1 rows read/written, storage, Worker CPU, WASM bundle size, Argon2id latency, and iOS memory retention under A23 burst profiles.
  - **Stop / redirect condition:** If D1 free-tier read/write/storage limits, Worker CPU limits, or iOS PWA memory/install constraints fail, optimize batching/indexing/KDF parameters and re-measure before building application forms.
- **Gate 1 — Core Vault MVP (Manual Entry):**
  - All 7 entry types (with manual payment card entry), archived banks (A16), offline search/favorites/recents, password generator, EN/RU localization, Light/Dark/System themes, encrypted & plaintext export/validation/restore, invitations, admin/revocation/disablement/deletion, password change, and backup reminders.
- **Gate 2 — Risky Device-Specific Features:**
  - **Offline card OCR (Latin + Cyrillic):** Benchmark bundled recognizer independently on the weakest supported phone in airplane mode (asset size, peak RAM, latency, partial-result quality). Manual card entry stays fully functional regardless of OCR tuning.
  - **Optional device authentication (A14/A15):** Verify offline-restart behavior separately across every A6 environment; expose the enrollment switch only where verified, always retaining master-password unlock.

---

## Architecture Decisions

Durable constraints for the first release. Shared cross-cutting mechanics live in [Technical Architecture — Core Models](#technical-architecture--core-models); detailed test fixtures and race matrices live in [Verification & Acceptance Matrix](#verification--acceptance-matrix).

### A1 — AK0 owns the application core and vault cryptography

AK0 owns vault rules, validation, conflict handling, state transitions, sync planning, serialization, vault/backup encryption and decryption, key derivation/wrapping policy, password generation, and the unlocked in-memory search index. Cryptographic primitives are supplied by audited Rust libraries linked into AK0’s `wasm32` target (XChaCha20-Poly1305, HKDF-SHA256, Argon2id, SHA-256, `zeroize`) with platform CSPRNG via synchronous import. TypeScript renders the interface and runs thin, stateless browser and Cloudflare host adapters (§1); it never chooses business transitions. The service independently enforces permissions without receiving decrypted vault contents.

### A2 — Evolve AK0 alongside PwdMngr

Start from `AgentKernelLab` pinned at commit `dc803e3` (`AK0/0.4` `profile data` with synchronous `--target wasm-data`, tagged-ADT JSON, `Bytes` Base64 codecs, `record with`, Unicode helpers, and audited RustCrypto/CSPRNG intrinsics in `runtime_wasm/`). Extend AK0 further only when a vault workflow cannot be expressed cleanly, rather than moving business rules into TypeScript. For each extension, specify failure cases, verify compiler and generated bindings against independent examples, and pin the tested compiler revision before the app depends on it.

### A3 — Synchronous AK0 transitions with explicit emit/receive host effects

*(Supersedes the earlier native AK0 `async` proposal.)* Express workflows as synchronous AK0 state transitions emitting typed host effects and receiving fenced completion events (§1). Native AK0 `async`/`await` remains excluded unless a Gate 0 prototype proves this boundary cannot meet a named requirement. All durable workflow state (outbox, pending restore, pending password change, locks) lives in explicit serializable AK0 data persisted in IndexedDB/D1 so live timeout recovery and cold-restart recovery share one code path.

### A4 — Encrypt and sync individual entries

Each device encrypts each entry and bank record separately under the vault key (AEAD with entry/account/generation associated data). Ordinary sync transfers only changed records and sync metadata, never unchanged entries or plaintext titles, types, field values, or search text. Server logs must never record entry IDs, account/device IDs, or payloads. Backups and confirmed replacement still cover the whole vault; never replay edits from a replaced generation.

### A5 — Last edit wins; deletion wins over every edit

Capture `edited_at` on the client in UTC when saved (even offline) and keep it unchanged on retry. Record `arrived_at` on first server receipt. Deduplicate retries by `op_id` before ordering. Within the active generation, deletion always wins (retaining a tombstone so unseen or late edits cannot resurrect that ID); otherwise order by `min(edited_at, arrived_at)` with later `arrived_at` breaking ties between distinct operations. No conflict UI, competing versions, or edit history.

### A6 — First-release devices and browsers

Target current and recent browser releases, not legacy browsers. Record exact OS and browser versions in release verification.

| Platform | Required environments |
| --- | --- |
| Windows | Chrome and Edge |
| iPhone and iPad | Safari and the installed Home Screen PWA on each |
| Android | Chrome and the installed PWA |
| macOS | Safari and Chrome |

Limiting older browsers narrows the test matrix but never relaxes backward compatibility for previously released backup formats.

### A7 — IndexedDB for offline storage

Store encrypted entries, encrypted drafts, the pending outbox, sync cursor, and device settings in an IndexedDB database scoped to the immutable `account_id` (never the reusable username). Keep decrypted search data only inside WASM memory while unlocked and zeroize it on lock. Encrypt before opening the write transaction; commit entry, outbox op, and draft removal atomically (§2). Never await network inside an IndexedDB transaction. Clearing browser storage can lose unsynced work; local storage never replaces independent backups.

### A8 — One offline account per browser profile

Keep at most one family member’s local vault in a browser profile. Locking preserves encrypted data, drafts, and pending work for offline use. Switching accounts requires explicit sign-out and full removal of the prior local vault (and in-memory keys/search index) before admitting the next account. Sign-out never modifies the server vault or other devices. Shared computers use separate browser profiles.

### A9 — Allow voluntary sign-out offline after a warning

If unsynced changes or unfinished drafts exist, display their counts separately and warn that removing the local vault permanently loses anything not saved elsewhere, offering **Cancel** and **Sign out and discard**. Cancellation leaves the vault intact; explicit discard completes local sign-out offline without waiting for connectivity (and cannot undo server-accepted writes). Recheck counts immediately before removal. This prompt does not apply to confirmed revocation, account deletion, or vault replacement.

### A10 — Sync entries only while unlocked

Locking pauses ordinary entry uploads, downloads, and retries while keeping pending edits encrypted locally. No closed-app background execution is required. While running and connected—even when locked—perform status-only checks (§3) for revocation, disablement, deletion, password-version changes, and vault replacement without transferring entries. Apply confirmed notices immediately; fetch replacement entries only after unlock.

### A11 — One unlocked window per local vault (no automatic takeover)

*(Simplified per Zoom Out #6.)* Only one tab or window sharing the same local vault may be unlocked and run ordinary sync, enforced via an exclusive browser lock (`navigator.locks`). If another window already holds the unlocked lock, keep the second window **locked** and show a localized prompt asking the user to lock or close the other window first. Do not attempt automatic cross-tab draft transfer or suspended-tab takeover in the first release. Independent devices are unaffected.

### A12 — Validate backups offline; restore only online

Export and fully validate encrypted or plaintext JSON backups offline (checking format version, schema, bank references, and—for encrypted files—backup password and AEAD integrity before showing creation date and entry count). Validation never mutates the vault or queues a restore. Restore requires an unlocked vault, connectivity, fresh master-password verification (A13), and explicit confirmation of the loss warning. Stage encrypted replacement data under a new generation and activate atomically via D1 batch only after completeness and A18 checks pass; never discard prior local data until server confirmation.

### A13 — Verify identity again for sensitive actions

Follow the Fresh Re-Verification Summary in §3: an unlocked vault suffices for routine viewing, revealing, copying, editing, and password generation; export requires fresh master-password or verified device authentication even offline; restore, master-password change, and revoking another device strictly require fresh entry of the target account’s current master password. A failed, cancelled, or stale verification must never authorize an action or emit a file.

### A14 — Optional device authentication

“Unlock with device authentication” is off by default and enabled per device only on environments verified in Gate 2. Before enrollment, explain that the OS may accept a device PIN instead of biometrics and that passing it permits unlock and export. Never collect the OS PIN in the app, never use device auth for new-device sign-in, restore, password change, or revoking other devices, and always retain master-password access.

### A15 — Enroll device authentication separately on each device

Enabling device authentication requires fresh master-password re-entry followed by a fresh OS authentication check on that device. Disabling while unlocked requires no extra check. Sign-out, confirmed revocation, and confirmed master-password changes (A27) remove local enrollment.

### A16 — Archive banks without breaking card links

Each bank has a stable ID, editable name, and archive flag; payment cards reference the bank ID. Renaming updates display and search for all linked cards without rewriting card records. Offer Archive and Restore, not permanent deletion: hide archived banks from new card choices and OCR suggestions while keeping them visible on linked cards. Archive is an ordinary A5 edit; encrypt, sync, and back up both active and archived banks.

### A17 — Read-only access while restore confirmation is missing

When a submitted restore enters `StillUnknown` (§4), preserve the initiating device’s existing vault, drafts, and outbox, show the localized non-blocking notice (“Checking whether restore completed. Reconnect to continue.”), and restrict the unlocked vault to **read-only** (view, search, copy, and A13-verified export allowed; edits, ordinary sync, and new restores blocked). Persist the pending `op_id` across lock and restart and resolve automatically on reconnect before lifting restrictions or applying A12 cleanup.

### A18 — Confirm again if the live vault changes during restore

Bind the restore confirmation to `(expected_generation, expected_content_revision)`, where `content_revision` advances only on accepted mutations to live vault data (not duplicates, rejected ops, or staging writes). If `content_revision` changed in the same generation before activation, leave the live vault untouched and require renewed confirmation (**Cancel** vs. **Restore anyway** bound to the new revision). If `generation` changed, another restore already won; reject the stale attempt.

### A19 — Use one Cloudflare D1 database for the family

Store accounts, invitations, device authorizations, individually encrypted entries/banks, tombstones, sync metadata, operation outcomes, backup coverage metadata, and temporary staged restore rows in one production D1 database. Never store exported backup files or master passwords. Derive immutable `account_id` exclusively from verified authorization (never from a supplied username) and scope every read, write, lookup, and cleanup to `(account_id, generation)`. Use D1 transactional batches for conditional activation and atomic multi-table invariants.

### A20 — Keep minimal account deletion markers indefinitely

On permanent account deletion, remove the account’s active vault, authorizations, and device markers in the same transaction that writes a permanent D1 marker containing only `(account_id, deleted_at_utc)`. Never reuse `account_id`. Status-only checks (§3) return explicit deletion confirmation for that exact `account_id` even years later; only explicit confirmation authorizes a local wipe.

### A21 — Keep device revocation markers for the account’s lifetime

On single-device revocation, invalidate that authorization and record `(account_id, device_auth_id, revoked_at_utc)` in the same transaction, retaining it across temporary disablement/reactivation until permanent account deletion replaces it with the A20 marker. Status-only checks confirm revocation for the exact `(account_id, device_auth_id)`. Renewed sign-in always issues a fresh `device_auth_id` so delayed notices for an old ID can never wipe the new installation.

### A22 — Cancel interrupted restores that have not taken effect

Never resume an interrupted restore upload. On reconnect, automatically resolve the original `op_id` via §4: if uncommitted, atomically mark it permanently cancelled (blocking delayed staging/activation), delete only its staged rows, preserve the live vault/drafts/outbox, lift A17 read-only mode, and inform the user that retrying requires starting a fresh restore.

### A23 — Test above expected family usage

Use these engineering stress targets (not enforced user quotas or forecasts) to measure Cloudflare free-tier fit before release: **10 members, 5 devices/member, 2,000 entries/member, 100 daily changes/member** (realistic mix including entries up to 64 KB), plus burst tests of **20 devices reconnecting concurrently** and **2 simultaneous vault restores**. Measure storage (including tombstones, markers, indexes, and staging), D1 rows read/written, requests, and Worker CPU; optimize before proposing lower targets.

### A24 — Sync on activity and check every 60 seconds

Attempt upload immediately after a local save commits. Check for remote changes on unlock, reconnect, app return, **Sync now**, and every 60 seconds while open and unlocked (coalescing overlapping triggers and backing off on errors). Polling must never reset the idle lock timer. While locked, run status-only checks only (§3).

### A25 — Warn before saving a known outdated draft

Store the base entry `server_version` with each encrypted draft. If sync receives a newer version of that entry, update the saved entry without replacing the draft and warn (“This entry was changed on another device.”) on reopen and before save (no online check required). Offer **Discard my edits and reload** or **Save anyway** (commits full draft as a new A5 edit; re-check acknowledged version inside the save transaction). Never overwrite a known deletion (A26).

### A26 — Save an unfinished draft as a new entry after ordinary deletion

If ordinary sync deletes an entry that has an unfinished local draft, preserve the draft and show “This entry was deleted on another device.”, replacing overwrite with **Save as new** (creates an independent entry with a fresh ID in one A7 transaction, keeping the original ID deleted under A5) and **Discard**. Never auto-create a replacement entry. This does not apply to confirmed restore, device revocation, or account deletion.

### A27 — Reset device authentication everywhere after a master-password change

On confirmed password change, invalidate the initiating device’s A14/A15 enrollment immediately while keeping its current unlocked session open (never reopening a session that already locked). Other devices invalidate enrollment and lock immediately on confirmed notice (A42). Preserve saved data, drafts, and outbox everywhere; re-enabling requires the new master password plus a fresh OS check (A15). Duplicate notices for an already-authenticated `password_version` must not reset a newer enrollment.

### A28 — Verify the administrator before permanent account deletion

Require the administrator’s own current master password (never device auth or the target member’s password), typed target username, and explicit irreversible-loss confirmation bound to the target’s immutable `account_id`. Recheck current admin authority, target role (A32), last-admin constraint (A29), and username-to-`account_id` match atomically at commit before applying A20.

### A29 — Keep at least one active administrator

After initial setup, atomically reject any disablement, permanent deletion, or demotion that would leave zero enabled administrator accounts (disabled accounts and pending invitations do not count). A28 confirmations never override this rule.

### A30 — Create the first administrator and recover administrative access

For initial setup or full admin lockout, the project owner runs a dedicated maintenance command outside the PWA with authorized Cloudflare access to issue a single-use administrator invitation (kept private and out of logs; no public recovery endpoint or standing emergency code). Redeeming it creates a separate administrator account with a new master password and empty vault in one transaction, leaving existing accounts untouched.

### A31 — Only the project owner can grant administrator privileges

Only the project owner’s maintenance command may promote an existing member to administrator (applied to its immutable `account_id`, preserving its vault and keys). Reject any in-app or API promotion path; ordinary invitations create members only.

### A32 — Require owner demotion before disabling or deleting an administrator

Only the project owner’s maintenance command may demote an administrator (enforcing A29 atomically), immediately revoking admin authority while leaving the member account, vault, and keys intact. Reject in-app/API requests to demote, disable, or delete an administrator; after demotion, member disablement/deletion is a separate action.

### A33 — Cancel unused member invitations on demotion

In the same transaction that demotes an administrator (A32), permanently invalidate all unused member invitations issued by that `account_id`. Re-promotion never revives cancelled links. Leave other issuers’ invitations, owner-issued admin invitations (A30), and already-created accounts untouched.

### A34 — Register a member without a second approval

Redeeming a valid, unexpired, uncancelled single-use member invitation immediately creates an ordinary member account with an empty private vault in one transaction (checking expiry, A33 cancellation, unused status, and username uniqueness atomically). Opening/previewing the link never consumes it.

### A35 — Issue member invitations from an unlocked administrator session

An unlocked, online administrator can issue an ordinary member invitation without re-entering their master password (server verifies active admin authority on issuance; never queue offline).

### A36 — Expire ordinary member invitations after 24 hours

Single-use ordinary member invitations expire exactly 24 hours after server issuance, evaluated against server UTC time at registration commit (never client clock or form-open time). Admins may cancel unused links manually.

### A37 — Allow one administrator invitation for 15 minutes

Owner-issued administrator invitations (A30) expire 15 minutes after server issuance, with at most one outstanding across setup and recovery. Issuing a replacement atomically invalidates any prior unused admin link; the owner may also cancel it via maintenance command.

### A38 — Keep the vault key during ordinary master-password changes

Each new account generates an independent random vault key on the client, stored wrapped under a key derived from the master password. An ordinary online password change re-wraps the same vault key under the new master password without changing `generation` or re-uploading entries, committing the updated sign-in verifier, `password_version`, and wrapped key atomically (preserving drafts and outbox, applying A27). Ordinary password changes do not invalidate a previously stolen vault key.

### A39 — Migrate to a new account after suspected vault key exposure

Do not attempt in-place vault key rotation across offline devices in the first release. Export and validate an encrypted backup from a trusted device, check for missing device work, accept a new invitation in a separate trusted profile/device (A8), restore into the empty account (re-encrypting under a fresh vault key without copying old keys, authorizations, or admin role), verify contents, and separately delete the compromised account (A28–A32).

### A40 — Require all three character classes for master passwords

New or changed master passwords must be 15–128 Unicode code points inclusive with at least one uppercase letter, one decimal digit, and one symbol (Unicode punctuation or symbol; spaces count toward length but not as symbols). Support English and Russian (including uppercase `Ё`), allow paste, never trim or truncate, reject weak passwords via a local blocklist, and show a local strength meter without transmitting the password. Do not apply to existing unlocks, stored credentials, or the website password generator.

### A41 — Apply A40 to new encrypted backup passwords

Each encrypted JSON export requires an independent file password entered twice and matching, validated offline with A40’s rules, local blocklist, and strength meter (separate from A13 export authorization). Validation and restore always honor the file’s original format and password without enforcing newer creation rules.

### A42 — Lock other devices on confirmed master-password change

When another installation receives authoritative notice of a newer `password_version` (§3), hide secrets, lock all windows immediately, stop ordinary sync, remove local A14/A15 enrollment, preserve encrypted vault/drafts/outbox, and persist a mandatory online sign-in requirement across restarts. Ignore stale notices for an already-authenticated `password_version`.

### A43 — Lock immediately if a master-password change has an unknown outcome

When a submitted master-password change enters `StillUnknown` (§4), lock the initiating installation immediately without waiting for idle timeout, hide secrets, preserve encrypted data/drafts/outbox, pause ordinary sync, and persist across restarts a block on local unlock (including device auth) and export until §4 resolves the original `op_id`. Never unlock automatically on resolution; apply A27 on confirmed success, or lift the lock without invalidating enrollment on confirmed failure (subject to newer notices).

---

## Verification & Acceptance Matrix

Consolidated verification obligations separated from the durable architectural constraints above (Zoom Out #8). All pre-release tests use synthetic fictional records only.

| Area | Required Verification Scenarios |
| --- | --- |
| **AK0 Core & Emit/Receive (A1–A3)** | Deterministic unit tests of AK0 `profile data` WASM transitions: offline save, reconnect delta sync, `CancelOp` racing commit vs. abort, late replies after lock/revocation/account switch, non-reentrant dispatch, zeroization on lock, disposable KDF WASM memory release on iOS Safari. |
| **Ordering & Sync (A4, A5, A7, A24)** | Changing one login uploads zero unchanged entries; reversed delivery (`09:00` uploaded at `12:00` loses to `10:00`), equal effective times (`arrived_at` tie-break), duplicate retries (no priority gain, no `change_seq` bump), future-clock capping, deletion before creation, old-generation rejection, interrupted IndexedDB commit before/after `oncomplete`, storage-full retry, crash mid-pull page (atomic `last_seq`), idle poll never resetting lock timer. |
| **Drafts & Local Safety (A8–A11, A25–A26, B12)** | Offline sign-out cancel vs. discard (drafts only, outbox only, both) + cross-tab count recheck + restart check; second tab stays locked when first holds lock + unlocks cleanly after first locks/closes; app switch masking & camera stop before/after timeout; delayed OCR/photo arrival after lock; A25 overwrite vs. reload vs. dismiss + concurrent change during confirmation; A26 save-as-new (at most one entry, deleted ID untouched) vs. discard. |
| **Backups, Restore & Coverage (A12, A16–A18, A22, A41, B5–B6)** | Offline export/validation of encrypted & plaintext JSON (wrong password, corrupt file, future format version, legacy format import); bank rename/archive/restore + offline card link race; restore timeout before/after D1 commit → A17 read-only across restart + export allowed + automatic §4 resolution; A18 live edit during staging → cancel vs. restore anyway + second edit + generation race; A22 cancellation racing activation in both orders + delayed request rejection + post-TTL resolution; Zoom Out #5 coverage race (laptop exports at `seq 10`, phone pushes `seq 11`, laptop confirms → phone keeps reminder). |
| **Authority, Passwords & Admin (A13–A15, A20–A21, A27–A39, A40, A42–A43)** | A40 boundary lengths (`14, 15, 128, 129`), missing classes, space vs. symbol, Cyrillic `Ё`, pasted input, blocklist; A13 offline export with master password & device auth, blocked device auth on restore/pw-change/revoke; A15 cancelled second check & late result after lock; A38/A27/A42/A43 uninterrupted success vs. lost reply before/after commit vs. other device offline returning with pending edits + duplicate notice after re-enrollment; A20/A21 returning device after 6 months with expired session, username reuse, interrupted wipe cleanup, renewed `device_auth_id` ignoring old notice; A28–A37 wrong admin password, username mismatch, concurrent last-admin removal race, owner promotion/demotion racing deletion/invite redemption, 24h/15m expiry boundaries, concurrent single-use redemption. |
| **D1 Isolation, Capacity & Privacy (A6, A19, A23, B2–B3, R5)** | Two fictional accounts sharing identical entry IDs (zero cross-tenant visibility); A23 steady-state & burst tests (20 concurrent reconnects, 2 simultaneous restores) against Cloudflare D1 & Worker free-tier limits; throttling leaves outbox intact; distinctive canary strings absent from client diagnostics, Worker logs, and error paths; Gate 0/2 testing on every A6 platform/installed PWA and offline Latin+Cyrillic OCR benchmark on weakest phone. |

## Open Questions

- **Device authentication matrix (Gate 2):** Which A6 environments (especially iOS/iPadOS Home Screen PWAs and Android PWAs) reliably support offline-restart device authentication (WebAuthn PRF or OS-gated local credential) without weakening A14?
- **Phase 2 server codegen (optional):** After Gate 0 proves the thin TS Cloudflare Worker + synchronous AK0 WASM boundary, decide whether to upgrade the Worker shell to an AK0-generated `worker.ts` shim with compile-time D1 SQL/tenant checks (Option 2) or keep the thin handwritten adapter.
