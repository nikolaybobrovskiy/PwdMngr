# PwdMngr — private offline vaults for a family

* **Author:** Nikolay Bobrovskiy with Hermes
* **Status:** Draft — Overview & Goals approved; Technical Plan pending architecture decisions.
* **Date:** 2026-12-19
* **Scope:** [Approved first-release brief](./concepts_brief.md), including decisions made after the second review.

## Overview

PwdMngr is an installable web app for phones and computers. Each family member has a separate vault. Once a device has downloaded the vault, its owner can unlock it, find a login, copy a password and save a change without a connection. On reconnect, the app syncs saved changes across that person’s devices. Neither other family members nor the account administrator get access to the contents.

The project requires AK0 and production hosting within Cloudflare’s free tier. CalCalc and FrangipaniMenu are references for offline use and hosting, not evidence that the vault will work within those constraints. The family trusts the project owner as the sole publisher of the software that runs on unlocked devices.

## The Problem

A phone and a computer can disagree about a password. If both were edited offline, silently choosing the last upload could discard the only working login. Waiting for the user to resolve that disagreement should not delay an unrelated card update. A user needs to see whether a change is saved on this device, synced elsewhere or still in conflict.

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
- Hide sensitive content and stop the camera as soon as the user leaves. Before timeout, resume the same screen with edits intact, secrets masked and the camera stopped. Accept a selected photo only if the vault stayed unlocked. Support manual lock and configurable timeouts, initially five minutes idle or one minute away. On lock, preserve ordinary edits as encrypted local drafts but discard temporary images and unconfirmed scan results. Offer biometric unlock only where verified.
- Change the master password online only. Require other devices to authenticate again before syncing, without erasing pending work. A disconnected device may still unlock its existing copy with the old password until it reconnects.
- Distinguish the following actions. An offline device cannot act on a notice it has not received. A connection error or expired session is never proof that data should be erased.

| Action | Immediate service effect | Device behavior on confirmed notice |
| --- | --- | --- |
| Revoke one device | Block that device’s sync. | Wipe that account’s local data, including pending work and keys. Require fresh online sign-in and download before use or export. |
| Temporarily disable an account | Block sign-in and sync across the account. | Lock and disable local unlock, preserving encrypted data. Require fresh online sign-in after reactivation. |
| Permanently delete an account | After the administrator types the username, invalidate authorizations and remove the account and vault from the active database. | Wipe that account’s data on every notified device. Independent exports remain untouched. Reusing the username creates a separate identity. |

### Sync and recovery

- Preserve competing saved versions for explicit resolution while unrelated changes continue syncing. If a previously unseen edit arrives after deletion won, keep the item off the normal list and offer recovery or confirmation of deletion. Retrying that same edit must not reopen a resolved conflict.
- Export a complete snapshot of the saved data known to this device, including unsynced changes, unresolved versions and the bank list. Exclude drafts, sign-in state, device permissions and upload queues. Explain that another device may have newer changes. Offer JSON encrypted with a password chosen for that export, or plaintext with an explicit warning.
- Remind users in the app after seven days if saved changes remain uncovered. Start with the first save if there is no backup. Count an export only when the user confirms the file was saved. A backup elsewhere clears a reminder only if that snapshot covers the changes. Allow a one-week snooze.
- Validate the entire backup before replacing anything. On confirmed success, replace only the selected vault. Every device discards prior drafts and pending work when it learns of replacement. Never replay old uploads. Preserve existing data on failure or while the outcome is uncertain. Treat restored data as covered, reset snooze and start a fresh reminder cycle from restore, keeping the file creation date separate.
- Import all previously released backup formats. If sync requires an app update, keep local unlock, reading, editing and export available. Preserve drafts and pending edits through the update, then check for replacement before resuming sync.

## Non-Goals

- No shared items, administrator access to secrets, public registration, external identity provider, email recovery or server reset of a forgotten master password.
- No automatic merging of competing fields, permanent edit history, or merging a backup with existing data. No recovery copy of work intentionally discarded by a confirmed restore or wipe.
- No promise of erasing a disconnected device or recalling independently exported files.
- No browser extension, autofill, remote card recognition, third-party analytics, advertising, externally hosted executable scripts or automatic diagnostic uploads.
- Tags and custom fields are not first-release requirements.

## Architecture decisions

### A1 — AK0 owns the application core

AK0 owns vault rules, validation, conflict handling, application state transitions and the order of sync operations. Target WebAssembly on both the device and Cloudflare. TypeScript renders the interface, calls browser and hosting APIs, invokes established cryptographic libraries and reports results to AK0. It does not choose the next business action. The service independently enforces permissions without receiving decrypted vault contents.

For example, if a restore request times out, TypeScript reports the timeout. AK0 keeps the outcome pending and requests confirmation. Only confirmed replacement permits AK0 to order cleanup of the prior vault. No adapter may decide that a timeout means success.

### A2 — Evolve AK0 alongside PwdMngr

When a vault workflow cannot be expressed cleanly in AK0, extend the language rather than moving its decisions into TypeScript. Start from [AK0/0.21](../AgentKernelLab/SPEC-0.21.md) at `2457db7`. Text, collections, iteration, nested records, enums, optional values and controlled host calls are candidates, not a mandatory language release before app development.

For each extension, identify the workflow that needs it, specify behavior and failure cases, and verify the compiler and generated bindings against independent examples before the app depends on it. Pin the tested compiler revision. Demonstrate the boundary with invented records on the device and service before using family data. Compiler work can delay the corresponding app feature; it must not silently change who owns the rules.

### A3 — Native asynchronous functions in AK0

Write workflows as sequential AK0 functions that await explicitly declared host operations. TypeScript implements those operations and returns results or errors. For example, AK0 awaits encryption, then local persistence, and only reports a saved edit once the local transaction commits. Sync is separate: a failed upload leaves the saved edit pending. Application authors do not have to express each step as a command and a matching event.

This requires new compiler and runtime support. Verify suspension, resumption, cancellation and error handling in the browser and on Cloudflare. A suspended function is not durable storage. After restart, recover pending work from committed state. Cancellation does not prove that a remote write failed. Test an interrupted restore, duplicate responses and a late result after lock or revocation; stale results must neither expose secrets nor replay a completed operation.

### A4 — Encrypt and sync individual entries

Each device encrypts each entry separately. When one login changes, ordinary sync transfers the changed entry and the information needed to sync it, not the rest of the vault. The service can observe opaque entry identifiers, encrypted sizes and update activity. Keep titles, entry types, field values and search text private. Visibility to the sync service does not permit logging those identifiers or payloads.

Preserve competing versions for manual resolution without blocking unrelated entries. Verify with two devices that an edit to one login does not upload unchanged entries, and that a separate card update still syncs during a login conflict. Full backup export and confirmed vault replacement retain their whole-vault semantics. Do not use the incremental sync path to replay edits from a replaced vault.

## Open Questions

- Which phone and desktop environments must pass installation, offline restart, app switching, update and storage-loss tests? Which can support optional biometric unlock?
- Should the service track competing encrypted versions separately, or should devices keep them inside one encrypted entry?
- How will the service distinguish interrupted restores from successful ones and communicate confirmed deletion to a returning device after invalidating its session? How will reconnects and restores stay within the hosting budget?
