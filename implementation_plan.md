# PwdMngr — Phased AK0 Additions & Application Implementation Plan

* **Date:** 2026-12-20
* **Architecture Reference:** [design_draft.md](./design_draft.md) (post–Stage 5 Zoom Out revision)
* **AK0 Pinned Revision:** `I:\Projects\AgentKernelLab` commit `5fb9819` (`5fb98193629f16ab8ba47d452d0e76aa57b0934a`, `AK0/0.4`) — Part 1 (Phases A, B & C) completed and verified.
* **Core Constraint:** Synchronous AK0 WebAssembly (`profile data` → `wasm32`) with explicit **emit/receive** host effects and linked RustCrypto primitives — **no native AK0 `async`/`await`**.

---

## Part 1 — AK0 Compiler & Runtime Additions (`I:\Projects\AgentKernelLab`)

Under A2, every compiler/runtime extension is specified with failure cases, tested against independent non-PwdMngr fixtures, verified with zero regressions on existing `0.21` / `0.3` / `0.4` suites, and pinned by commit hash before PwdMngr depends on it.

### Phase A — Make `ak0_compat` WASM-Clean & Add `wasm-data` Support Crates

1. **Feature-gate SQLite in `runtime_v3/ak0_compat`:**
   - In `runtime_v3/ak0_compat/Cargo.toml`, change `rusqlite` to optional under `default = ["sqlite"]` / `sqlite = ["dep:rusqlite"]`.
   - Gate `sqlite_codecs.rs` behind `#[cfg(feature = "sqlite")]` in `runtime_v3/ak0_compat/src/lib.rs`.
   - Keep `Uuid`, `Date`, `Instant`, `JsonValue`, `JsonError`, `text`, and `decimal_text` compiling natively on both `x86_64-pc-windows-msvc` and `wasm32-unknown-unknown`.
   - **Verify:** Existing `runtime_v3` Cargo tests pass unchanged; `cargo check --target wasm32-unknown-unknown --no-default-features -p ak0_compat` passes.

2. **Add `runtime_wasm/ak0_wasm_rt` (core WASM boundary + crypto intrinsics):**
   - **Dynamic linear-memory ABI** (replacing `ak_wasm_v2.py`’s fixed 4 KB static scratch):
     - Export `ak0_alloc(len: u32) -> *mut u8`, `ak0_free(ptr: *mut u8, len: u32)`, and `ak0_free_zeroize(ptr: *mut u8, len: u32)`.
     - Envelope convention for exported functions: host writes UTF-8 JSON (or canonical binary) input into allocated buffer → calls `ak0_fn(in_ptr, in_len, out_meta_ptr) -> i32` → reads result bytes from `(out_ptr, out_len)` → frees/zeroizes buffers.
     - Supports payloads well beyond A23’s 64 KB entry target and full-vault backup JSON without fixed scratch truncation.
   - **Synchronous platform CSPRNG import:**
     - `extern "C" { fn ak0_host_random_fill(ptr: *mut u8, len: u32) -> i32; }`
     - Backed in generated TypeScript by `crypto.getRandomValues(...)` (synchronous in browsers, Web Workers, and Cloudflare Workers). Non-zero return maps to `CryptoError::RngFailed`.
   - **Audited RustCrypto intrinsics (zero custom crypto in `.ak0`):**
     - `chacha20poly1305` (XChaCha20-Poly1305, 24-byte nonce, AEAD with AAD)
     - `hkdf` + `sha2` (HKDF-SHA256, SHA-256)
     - `subtle` (constant-time byte comparison)
     - `zeroize` (explicit secret wiping on key/session teardown and buffer free)
     - `base64` (strict standard base64 encode/decode)
   - **Separate disposable KDF crate (`runtime_wasm/ak0_wasm_kdf`):**
     - Links `argon2` (`Argon2id`) into its own tiny standalone `.wasm` module (`pwdmngr_kdf.wasm`) with `ak0_argon2id_derive(...)` + `ak0_free_zeroize`.
     - Kept physically separate from the long-lived vault WASM instance so iOS Safari PWAs immediately reclaim Argon2id’s 32–64 MiB linear memory when the disposable instance is dropped.

### Phase B — Minimal `profile data` Language & Codec Additions

Extend `ak03` (`profile data;`) cleanly without breaking frozen Stage 1 `0.3` or `0.4` tests:

1. **Tagged-ADT JSON codecs (`@json(tagged_enum)`):**
   - Allow payload `enum`s annotated with `@json(tagged_enum)` to serialize/deserialize as discriminated JSON objects (`{"kind": "VariantName", "field": ...}`), using the same strict RFC 8259 limits and `JsonError` paths already in `ak0_compat`.
   - Enables `Event`, `HostEffect`, `VaultEntry`, `SyncOp`, and `StepOutput` to cross the WASM ↔ TS boundary cleanly with zero manual glue.
2. **`Bytes` wire encoding & `base64_decode`:**
   - Support `Bytes` in `@json(...)` structs/enums via canonical base64 strings, plus pure builtin `base64_decode(s: string) -> Result<Bytes, string>`.
3. **Record update expression (`record with { field: expr }`):**
   - Reuse the syntax/semantics already proven in `ak04` so immutable state-machine transitions stay concise.
4. **Unicode string helpers for A40 & EN/RU offline search:**
   - `str_has_upper_unicode(s: string) -> bool` (handles Latin + Cyrillic including `Ё`)
   - `str_has_ascii_digit(s: string) -> bool`
   - `str_has_symbol_or_punct(s: string) -> bool` (Unicode `P*`/`S*`, excluding whitespace so spaces never satisfy A40’s symbol rule)
   - `str_to_lower_unicode(s: string) -> string` (proper Unicode lowercase including `Ё` → `ё` for EN/RU case-insensitive search)
5. **Typed crypto & CSPRNG intrinsics (opt-in target capability on `wasm-data` builds):**
   - Built-in `CryptoError` enum (`InvalidKeyLength`, `InvalidNonceLength`, `AuthFailed`, `InvalidParameters`, `RngFailed`).
   - Intrinsics callable from `profile data` functions compiled with `--target wasm-data` (and native test runner):
     - `csprng_bytes(len: i64) -> Result<Bytes, CryptoError>`
     - `aead_seal(key: Bytes, nonce: Bytes, aad: Bytes, plaintext: Bytes) -> Result<Bytes, CryptoError>`
     - `aead_open(key: Bytes, nonce: Bytes, aad: Bytes, ciphertext: Bytes) -> Result<Bytes, CryptoError>`
     - `hkdf_sha256(ikm: Bytes, salt: Bytes, info: Bytes, out_len: i64) -> Result<Bytes, CryptoError>`
     - `sha256(data: Bytes) -> Bytes`
     - `ct_eq(a: Bytes, b: Bytes) -> bool`
   - Pure unit tests can inject a deterministic test RNG provider; release WASM imports strictly call `crypto.getRandomValues`.

### Phase C — `ak0.py export --target wasm-data` & TypeScript Codegen

1. **Compiler entrypoint (`ak_wasm_data.py` wired into `ak0.py export --target wasm-data`):**
   - Compiles a `profile data;` module (and acyclic `core`/`data` imports) to:
     - `<name>.wasm` (`wasm32-unknown-unknown`, `opt-level = "z"`, LTO, stripped)
     - `<name>.ts` (zero-dependency typed TypeScript module generating exact interfaces & discriminated union types for all exported `struct`s/`enum`s, memory alloc/free/zeroize helpers, synchronous `crypto.getRandomValues` import, and typed synchronous wrapper functions)
     - `ak0.json` manifest (revision SHA-256, `wasm_sha256`, exported functions, schema/ABI diff for `propose-decls`).
2. **Independent verification before PwdMngr uses it (A2):**
   - Write 3 standalone synthetic fixtures in `AgentKernelLab/tests/` (e.g., tagged-ADT state stepper, AEAD seal/open + tamper rejection + zeroize, EN/RU Unicode password validator).
   - Run full existing `ak0` / `ak03` / `ak04` regression suites + Node.js execution tests against generated `.wasm` + `.ts` artifacts.
   - Commit and pin the verified `AgentKernelLab` SHA in `PwdMngr`.

---

## Part 2 — PwdMngr Application Plan (`I:\Projects\PwdMngr`)

### Repository Layout

```text
i:\Projects\PwdMngr\
├── ak0\                    # AK0 profile data modules (single source of truth for rules)
│   ├── protocol.ak0        # Shared wire DTOs, A5 ordering, status/outcome/coverage types
│   ├── crypto_format.ak0   # Vault key wrap, per-entry AEAD, backup formats (v1+), A40/A41, password gen
│   ├── client_core.ak0     # Client state machine (State, Event, HostEffect), search index, drafts
│   └── worker_core.ak0     # Server request planner & D1 batch result interpreter
├── web\                    # Installable Vite + TypeScript PWA (EN/RU, Light/Dark themes)
│   ├── src\worker\         # Dedicated Web Worker hosting pwdmngr_core.wasm + disposable KDF loader
│   ├── src\adapters\       # IndexedDB (account-scoped transact), fetch, WebAuthn, locks, OCR, files
│   ├── src\ui\             # Thin UI views/components receiving masked/unmasked view models
│   └── public\             # PWA manifest, service worker precache, local icons (zero external scripts)
├── worker\                 # Cloudflare Worker + D1
│   ├── wrangler.jsonc      # Single production D1 binding + staging/test env
│   ├── migrations\         # D1 SQLite DDL + indexes
│   └── src\                # Thin TS Worker executing AK0-planned D1.batch(...) & HTTP framing
├── cli\                    # Owner-only maintenance CLI (A30, A31, A32, A37 via authorized CF access)
└── tests\                  # Deterministic AK0 WASM tests, Miniflare/D1 integration, A23 load harness, PWA E2E
```

---

### Gate 0 — Architecture, Crypto & Cloudflare Free-Tier Proof (Synthetic Data Only)

**Goal:** Prove the riskiest assumptions end-to-end before writing full UI forms or OCR.

1. **AK0 Core Slice (`protocol.ak0`, `crypto_format.ak0`, `client_core.ak0`, `worker_core.ak0`):**
   - Implement minimal synthetic entry type, XChaCha20-Poly1305 per-entry seal/open, A5 LWW/delete-wins ordering, `change_seq` delta pull cursor, `CancelOp` + `(op_id, session_epoch)` fencing, and §4 restore staging/activation/cancellation outcome handling.
   - Export `pwdmngr_core.wasm`, `pwdmngr_worker.wasm`, and `pwdmngr_kdf.wasm` with generated TS bindings.
2. **Browser Web Worker + Account-Scoped IndexedDB:**
   - Implement the non-reentrant emit/receive loop inside a dedicated Web Worker (`activeOps: Map<OpId, () => void>` for `AbortController` / `IDBTransaction.abort()` / disposable KDF `worker.terminate()`).
   - Implement account-scoped IndexedDB (`pwdmngr.account.<account_id>`) with atomic `transact(...)` writing `{entries, banks, drafts, outbox, meta}` together (following CalCalc’s `db.ts` pattern).
3. **Cloudflare Worker + D1 Schema (`migrations/0001_init.sql`):**
   - Tables: `accounts` (with `active_generation`, `head_seq`, `content_revision`, `password_version`, `active_restore_op_id`, `last_pw_change_op_id`, `last_backup_*`, `last_restore_*`, `enabled`, `is_admin`), `device_auths`, `vault_entries` (keyed by `(account_id, generation, entry_id)` + index on `(account_id, generation, change_seq)`), `sync_ops` (idempotency dedup by `(account_id, op_id)`), `restore_staged`, `operation_outcomes`, `account_deletion_markers` (A20), `device_revocation_markers` (A21), `invitations` (A33–A37).
   - Thin TS Worker running the bounded `ak0.plan -> env.DB.batch(...) -> ak0.decide` loop on `/api/status`, `/api/sync/push`, `/api/sync/changes`, `/api/restore/*`, `/api/ops/resolve`.
4. **Gate 0 Measurements & Stop/Optimize Criteria:**
   - Run synthetic two-device test (offline save → reconnect delta pull → interrupted restore with timeout before & after D1 commit → A17 read-only & A22 cancel) on real Cloudflare Workers + D1 and an installed mobile PWA (iOS Safari + Android Chrome).
   - Run A23 capacity harness: 10 synthetic accounts × 2,000 entries (mix up to 64 KB), 100 daily changes/member, 20 concurrent reconnects, 2 simultaneous restores.
   - Measure and record: D1 rows read/written, total D1 storage, Worker CPU ms/request, `.wasm` gzipped sizes, Argon2id unlock latency, iOS PWA memory after disposable KDF drop, and canary-string absence from all logs (R5).
   - **Exit Gate:** Must fit Cloudflare free tier with headroom and stay responsive/stable on installed mobile PWAs; if any metric misses, optimize batching, indexing, or KDF parameters and re-measure before Gate 1.

---

### Gate 1 — Core Vault MVP (Manual Entry, Full Security & Sync Compliance)

Build incrementally in 4 vertical slices, keeping every transition tested synchronously in AK0 WASM first:

#### Slice 1A — Accounts, Invitations, Password Policy & Admin
- Owner maintenance CLI (`cli/`) using authorized Cloudflare access for A30 (first admin / recovery 15m single-use invite), A31 (promote member), A32/A33 (demote admin + atomically cancel their unused member invites), and A37 (replace/cancel outstanding admin invite).
- In-app member invitation issuance (A35, 24h expiry A36) and redemption (A34) creating client-generated random vault key + wrapped key (A38).
- Local A40 master-password validator (15–128 Unicode code points, EN/RU incl. `Ё`, uppercase + digit + symbol, no trim/truncate, local blocklist + strength meter).
- Online master-password change (A38, A27, A42, A43) using the §4 outcome contract.
- Device list & single-device revocation (A21), temporary account disablement (B8), and permanent account deletion (A20, A28, A29).
- Status-only locked polling + unified §3 Device Action Matrix enforcement.

#### Slice 1B — Vault Records, Search, Drafts, Locking & Routine Sync
- All 7 entry types (Website login, Payment card with manual entry, Password, Secure note, Code, Passport, Simple note) + personal bank list with Archive/Restore (A16).
- In-WASM unlocked search index: live EN/RU case-insensitive matching across allowed fields + card last 4 digits + Simple note body (strictly excluding passwords, PINs, CVVs, codes, Secure note bodies), type filter, favorites-first alphabetical ordering, and recents (R10).
- Offline CSPRNG password generator (length, independent character-class toggles, lookalike exclusion, 5-segment strength meter, Generate/Use/Cancel, discarded on lock).
- Encrypted local drafts + A25 outdated-draft warning + A26 deleted-entry Save-as-new/Discard flow.
- Immediate hide/mask & camera stop on app switch (B12, R7), configurable idle/background timeouts (rechecked by wall-clock elapsed time on resume), A8 single-account profile + A9 offline sign-out warning, A11 exclusive window lock (`navigator.locks`, second tab stays locked), and A24 activity + 60s polling + **Sync now**.

#### Slice 1C — Backups, Restore, Coverage Reminders & Localization/Themes
- Versioned backup schema (`format_version: 1`) with encrypted (A41 double-entry password) and plaintext JSON export + full offline validation (A12, B6).
- Online staged restore with A13 fresh master-password check, A18 content-revision re-confirmation, A17 read-only unknown-outcome state, and A22 automatic cancellation.
- Cross-device backup coverage watermark (§5) + 7-day in-app reminder + 1-week snooze + post-restore reminder reset (B5, R8).
- Full offline English & Russian UI/errors/dates + Light/Dark/System themes via single-file CSS variable themes.
- Local-only diagnostics panel (B3, R11: app/service version, last sync, pending count, copyable error code, zero secrets).

#### Slice 1D — Automated Verification Suite
- Deterministic AK0 WASM test suite exercising every scenario in the `design_draft.md` Verification & Acceptance Matrix (A5 ordering, A17/A18/A22/A43 races, A20/A21 long-offline markers, A25/A26 draft races, §5 laptop-vs-phone backup coverage race, A28–A37 admin/invite races, A40/A41 password boundaries).
- Worker + local D1 integration tests (cross-tenant isolation with identical entry IDs, transactional batch rollbacks, TTL expiry & post-TTL resolution).
- Browser & PWA E2E tests (offline restart, storage pressure, app switch, version mismatch pause + upgrade preservation B6/R4).

---

### Gate 2 — Risky Device Features & Pre-Release Hardening

1. **Offline Bilingual Card OCR (Latin + Cyrillic):**
   - Integrate bundled local card recognition behind a replaceable TypeScript adapter effect (`RunCardOcr(op_id, image_bytes)` / `CancelOp`).
   - Benchmark in airplane mode on the weakest supported phone (asset download size, peak RAM, decode + inference latency, partial-result quality).
   - Wire suggestions into AK0 bank matching (active non-archived banks only, A16); discard images and unconfirmed suggestions immediately on cancel or lock (B12); never retain/upload images; keep CVV/PIN manual.
2. **Optional Device Authentication (A14/A15):**
   - Verify offline-restart unlock & export authorization (WebAuthn PRF / OS-gated local credential) separately on every A6 platform/browser/installed PWA.
   - Enable the enrollment toggle (requiring fresh master password + OS check + PIN disclosure) strictly on verified environments; keep master-password unlock everywhere.
3. **Pre-Production Release Verification:**
   - Complete the full A6 device/browser matrix (recording exact OS and browser versions), backup backward-compatibility & app-rollback rehearsal (B6, R4), and independent security/log-hygiene review before admitting any real family vault data.

---

### Optional Post-Gate-0 Upgrade Track (Server Codegen)

Once Gate 0 validates the real D1 schema, batch query shapes, and free-tier budgets, optionally evaluate upgrading the thin handwritten TS Cloudflare Worker shell (~100–200 lines) to an **AK0-generated `worker.ts` shim** derived from `schema`/`query`/`route` declarations—achieving zero handwritten server TypeScript and compile-time D1 tenant isolation while keeping the exact same synchronous AK0 WASM runtime.
