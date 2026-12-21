# PwdMngr — private offline vaults for a family

* **Author:** Nikolay Bobrovskiy with Hermes
* **Status:** Draft — Overview & Goals approved; Technical Plan pending architecture decisions.
* **Date:** 2026-12-19
* **Scope:** [Approved first-release brief](./concepts_brief.md), including decisions made after the second review.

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

Verify that changing one login uploads no unchanged entries and does not delay a separate card update. Backups and confirmed replacement still cover the whole vault. Never replay edits from a replaced vault.

### A5 — Last edit wins; deletion wins over every edit

Capture `EditedAt` on the client in UTC when the operation is saved, even offline. Keep it unchanged on upload and retry. Record `ArrivedAt` separately on first server receipt. For ordering only, use the earlier of these times to cap future clock readings. For distinct edits with equal effective times, the later server arrival wins. Deduplicate retries before ordering so a retry never gains priority.

Check account, authorization and vault generation first. Within that generation a deletion always wins, even before the first creation arrives. Keep a deletion marker for that ID. A late edit cannot resurrect it. No conflict screen, competing versions or history. A losing password may be lost permanently. Backups capture current saved local state, not prior versions.

Verify reversed delivery, equal times, duplicate retries, fast and slow clocks, deletion before creation and old-generation uploads after restore. A phone edit saved at 09:00 UTC and uploaded at 12:00 UTC must lose to a computer edit saved and received at 10:00 UTC.

### A6 — First-release devices and browsers

Target current and recent browser versions, not legacy releases. These are acceptance targets, not claims of tested compatibility.

| Platform | Required environments |
| --- | --- |
| Windows | Chrome and Edge |
| iPhone and iPad | Safari and the installed Home Screen PWA on each |
| Android | Chrome and the installed PWA |
| macOS | Safari and Chrome |

Record exact OS and browser versions in release tests. Check installation where available, offline restart, unlock, save, reconnect, app switching, offline card capture, update with queued work, and recovery after local storage loss. Test installed mobile apps separately from browser tabs. Verify device authentication separately; always retain master-password unlock. Limiting older versions reduces the test matrix but does not relax backup compatibility.

### A7 — IndexedDB for offline storage

Use IndexedDB for encrypted entries, encrypted drafts, the pending sync queue and device settings. Scope vault data to the immutable account identity, never the reusable username. Keep search data in memory only while unlocked and clear it on lock. This avoids a separate SQL engine but requires explicit handling of storage failures and upgrades.

Encrypt before starting the write transaction. Commit the entry, its pending sync operation (including the original UTC edit time) and removal of the corresponding draft together. Report a local save only after commit. If the write fails, preserve the previous state and let the user retry. Never wait for the network inside this transaction.

Test interrupted writes before and after commit, a full store, and restart offline with pending work. Clearing browser data can lose unsynced work; neither sync nor local storage replaces independent backups.

### A8 — One offline account per browser profile

Keep only one family member’s local vault in a browser profile. Locking preserves the encrypted vault, drafts and pending work for offline use. Switching accounts requires signing out and removing the existing local vault first. Sign-out affects neither the server vault nor other devices. Family members who need separate offline access on a shared computer use separate browser profiles.

This removes the account switcher but makes sign-out a local data-loss boundary. Test a switch with another tab open, interrupted cleanup and a delayed response for the old account. Do not admit a new account until cleanup completes. Verify that old keys, search results, drafts and queued operations cannot reach the next account.

### A9 — Allow voluntary sign-out offline after a warning

If unsynced changes or unfinished drafts exist, show their counts separately and warn that removing the local vault permanently loses anything not saved elsewhere. Offer **Cancel** and **Sign out and discard**. Cancellation or dismissal leaves the vault and pending work intact. Explicit discard completes local sign-out without waiting for connectivity. It cannot undo a write already accepted by the server. Locking remains non-destructive.

Test offline cancellation and discard with drafts only, pending saves only and both together. Recheck counts before removal if another tab changes the pending work. After discard, verify that restarting offline cannot reopen the vault or retry a queued upload. This prompt does not apply to confirmed revocation, account deletion or replacement.

### A10 — Sync entries only while unlocked

Locking pauses ordinary uploads, downloads and retries. Keep pending edits encrypted locally. Reconnecting while locked does not transfer entries. A new password may therefore exist only on this device until the next connected unlock. No closed-app background execution is required.

While running and connected, even when locked, check for device revocation, account disablement or deletion, credential changes and vault replacement without fetching entries. Apply confirmed notices under the existing access and restore rules. After confirmed replacement, discard prior-generation work and prevent access to the stale vault; fetch replacement entries only after unlock. Never infer a wipe from a failed check.

On unlock or reconnect while unlocked, verify authorization, compatibility and generation and resolve any pending restore (A17) before automatically resuming sync. Test reconnect while locked, a revocation during lock and locking mid-upload. A late response cannot unlock the vault or start another transfer. Reconcile uncertain uploads by their original operation IDs after unlock.

### A11 — One unlocked window per local vault

Only one tab or window sharing the same local vault may be unlocked and run ordinary sync. A successful unlock in another window transfers control: lock the previous window, preserve ordinary edits as encrypted drafts and stop its sync before exposing the vault in the new window. A failed unlock does not displace the current window. Independent devices are unaffected.

This gives up side-by-side editing. Test simultaneous unlocks, transfer during a save, and a suspended window returning after transfer. A stale window must not display secrets, write drafts or restart sync without a fresh unlock. If exclusive control cannot be established, keep the new window locked.

### A12 — Validate backups offline; restore only online

Export and validate either JSON format without a connection. Check the entire file locally, including format, version and references. For encrypted files, verify the backup password and integrity before showing the creation date and entry count. Plaintext validation can detect malformed data but cannot prove who created the file. Validation alone never changes the vault or queues a restore.

Require an unlocked target vault, connectivity and explicit confirmation of the loss warning. Stage the encrypted replacement separately. Activate it only if the expected vault generation is still current. Do not clear existing data until the server confirms the switch. If the response is lost, check the original operation before retrying. This delays recovery during outages but prevents a queued offline restore from replacing newer data without notice.

Test offline validation of both formats, wrong passwords, damaged files, two devices attempting replacement, and disconnection before and after the server commits. Verify that only confirmed replacement triggers cleanup and resets reminders.

### A13 — Verify identity again for sensitive actions

An unlocked vault is enough to view, reveal, copy, edit or generate a password. Validating an encrypted backup requires its own password, not the vault password. Validation grants no right to replace a vault.

Require a fresh local master-password or supported device check for each export, including offline. This applies to both formats. The separate password chosen to encrypt a file does not authorize export. Keep the plaintext warning. Require fresh entry of the target account’s current master password to restore, change that password or revoke another device. Device authentication cannot replace that check.

Someone who forgets the master password can still export if previously configured device verification succeeds. An open vault alone is not enough. Test both export formats offline, missing device authentication support, cancellation, failure, and a lock or account switch during verification. A failed or stale check must not produce a file or authorize a change.

### A14 — Optional device authentication

“Unlock with device authentication” is off by default. Enable it separately on each device. Before enrollment, explain that the operating system may accept a device PIN instead of a biometric check. Anyone able to pass that check could unlock and export the vault. Require a fresh check for every export. Never collect the device PIN in the app.

This option does not authorize sign-in on a new device, restore, master-password changes or revoking another device. Retain master-password access. Verify offline restart, both export formats, cancellation, unavailable credentials and removal of local access after sign-out or revocation. Do not offer the shortcut where it cannot securely unlock the encrypted data.

### A15 — Enroll device authentication separately on each device

Every time the user enables this shortcut, require re-entry of the master password followed by a fresh operating-system check. An unlocked vault alone is not enough. Enable it only on this device after both checks succeed. While unlocked, the user may disable it without another check. Keep master-password unlock available. Sign-out and confirmed revocation remove the local enrollment.

A27 applies the reset to every device, including the one changing the password. Signing in with the new password does not turn the shortcut back on. Test a cancelled second check and a late result after lock.

### A16 — Archive banks without breaking card links

Each bank has a stable ID, an editable name and an archive flag. Cards refer to the ID. Renaming a bank changes the displayed and searchable name for all linked cards without rewriting them. Offer Archive and Restore, not permanent deletion. Hide archived banks from new card choices and scan suggestions, but keep showing them on linked cards. Editing an unrelated card field must not force a bank change.

Archive is an edit under A5, not a deletion. Encrypt and sync both active and archived banks and include both in either backup format. A plaintext export remains plaintext. This retains unused bank records but avoids broken references. Test a phone saving a card offline while a computer archives its bank. Sync in either order: the card stays linked and the bank stays archived. Verify rename, search, restore to the active list and both backup round trips.

### A17 — Read-only access while restore confirmation is missing

If the server may have activated a restore but the response is missing, keep the initiating device’s existing vault, drafts and pending work intact. Show a non-blocking, localized notice: “Checking whether restore completed. Reconnect to continue.” While unlocked, allow viewing, searching, copying and exporting the pre-restore snapshot with the usual A13 checks. Block edits, ordinary sync and another restore. This prevents new edits from being lost if the replacement already succeeded.

Keep the original operation ID and pending state across lock, tab handoff and restart. Automatically check that operation on reconnect without submitting a second replacement. Keep access restrictions and confirmed revocation in force. On confirmed success apply A12 and discard prior-generation work. On confirmed failure lift the restriction without clearing local work, subject to current authorization and generation. A timeout is neither outcome.

Test losing the reply before and after commit, reopening offline, exporting with fresh verification, and reconnecting repeatedly. Verify no queued edit uploads while the outcome is unknown and no second restore is issued.

### A18 — Confirm again if the live vault changes during restore

Bind the restore warning to the current vault generation and its server content revision. Advance the revision on each accepted change to live vault data, not on duplicate requests, rejected edits or staging uploads. At activation, check both values and switch the active vault in one transaction. If a change committed first in the same generation, leave the live vault untouched and show: “Your vault has changed since you started restoring. Continuing will permanently discard these newer changes.”

**Cancel** abandons the staged replacement without changing the live vault. **Restore anyway** authorizes replacement only for the newly displayed revision. Repeat the check if more changes arrive. A different generation means another restore already won: reject the stale attempt rather than overriding it. Unsynced offline changes cannot trigger this warning and remain subject to the confirmed replacement rule.

Test a phone edit before activation, cancellation, a second edit after renewed confirmation and a duplicate retry. If activation wins the race, reject the late old-generation write. If the response is lost, use A17 to check the original outcome before any new attempt.

### A19 — Use one Cloudflare D1 database for the family

Store accounts, invitations, device authorizations, individually encrypted entries and banks, sync metadata, deletion markers, backup reminder metadata and temporary encrypted restore data in one PwdMngr production database. Do not store exported backup files or master passwords. One database simplifies coordination but makes account isolation essential. Derive the immutable account ID from verified authorization, never from a supplied username. Scope every vault read, write, operation lookup and cleanup to that account and the relevant generation. Administration grants no vault access.

Stage a replacement under a new generation in bounded batches. Keep it invisible until complete. Use a D1 transactional batch to conditionally switch the active generation and record the original operation’s outcome together. Check authorization, staging completeness, generation and A18 revision at the switch. A conditional update affecting zero rows must not record success or trigger cleanup. On a lost response, look up the account-scoped operation ID (A17); absence alone does not prove failure.

Verify isolation with two fictional accounts using identical entry IDs. Exercise competing writes, interrupted staging and quota exhaustion. Measure peak storage with live and staged data, indexes and deletion markers, plus rows read and written during reconnect, restore and cleanup. Check against Cloudflare’s D1 limits and pricing before release; free-tier fit is not yet proven.

### A20 — Keep minimal account deletion markers indefinitely

When permanently deleting an account, commit the removal of its active data and authorizations together with a separate D1 marker containing only the opaque, immutable account ID and deletion timestamp in UTC. Never reuse that ID. Retain the marker indefinitely so even a device offline for years can confirm deletion. The cost is permanent retention of those two fields. The marker cannot restore the account or grant access.

Allow a returning installation to check deletion status after session invalidation without granting vault access. Require an authenticated service response explicitly confirming deletion for the exact local account ID. Neither a missing account, an expired session nor a failed check authorizes a wipe. On confirmation, lock immediately and finish any interrupted cleanup before allowing access. Independent exports are unaffected.

Test a phone returning six months later with an expired session, a new account using the same username, a delayed notice after account switching and a restart during cleanup. Only the deleted identity’s local data may be removed.

### A21 — Keep device revocation markers for the account’s lifetime

When revoking a device, block its authorization and record only the immutable account ID, revoked device authorization ID and UTC revocation timestamp in the same transaction. Retain the marker even during temporary disablement and after reactivation. This retains a small record per revocation so a device returning years later can still receive explicit notice. On permanent account deletion, remove all its device markers in the same transaction that creates the A20 account marker.

Allow status checks after session invalidation without restoring vault access. Before wiping, verify that the service confirms revocation for both the local account and its current authorization ID. Lock and finish cleanup before admitting a fresh sign-in. Issue a new authorization ID on renewed access, even on the same phone. Never reuse the revoked ID or apply its delayed notice to the new authorization.

Test a long-offline phone with pending edits, interrupted cleanup, reauthorization followed by a delayed notice, and account deletion before the phone reconnects. Verify that other devices remain unaffected by single-device revocation and that the A20 marker alone suffices after account deletion.

### A22 — Cancel interrupted restores that have not taken effect

On reconnect, automatically ask the service to resolve the original account-scoped restore ID. Do not resume the upload. In one transaction, return an already committed outcome or permanently cancel the uncommitted attempt. If the initial request never arrived, record cancellation for that ID so a delayed request cannot start it. Repeated checks return the same decision. Reject any later staging or activation for a cancelled ID.

After confirmed cancellation, delete only that attempt’s staged data. Keep the live vault, local edits and drafts intact. Resume editing and sync under the usual access and generation checks. Tell the user the restore was cancelled and that starting again requires selecting the backup and confirming a new restore. This trades re-uploading the file for a simpler recovery path.

If activation won the race, apply the confirmed replacement under A12. If the outcome remains unknown, stay read-only under A17. Test disconnection halfway through upload, cancellation racing activation in both orders, a lost cancellation reply, restart and delayed requests. Verify that cleanup never deletes the active generation.

### A23 — Test above expected family usage

The owner expects substantially lighter daily use. Keep these as engineering test targets, not enforced limits, usage forecasts or measured capacity: 10 members, 5 devices per member, 2,000 entries and 100 daily changes per member. Include individual entries up to 64 KB in a realistic mix of fictional records. Test 20 devices reconnecting together with offline work and 2 simultaneous vault restores.

Measure ordinary use separately from bursts. Do not assume every entry is 64 KB. Include abandoned accounts, accumulated deletion and revocation markers, backup coverage records, indexes and temporary restore data. Record peak storage, requests, worker CPU and database reads and writes. Verify that throttling leaves pending work intact and never reports an unaccepted upload as synced. If the free-tier budget is exceeded, optimize and retest before proposing reduced targets.

### A24 — Sync on activity and check every 60 seconds

After a local save commits, immediately attempt to upload pending changes. Check for remote changes immediately on unlock, reconnect and return to the app, then every 60 seconds while open and unlocked. Offer **Sync now** for an immediate check. Apply A10 authorization, compatibility, generation and restore checks to every trigger. While locked, check only for account and device instructions, including vault replacement. Do not depend on execution while closed.

An already open device may show the previous value for about a minute under normal conditions. This avoids a persistent connection; it is not a delivery deadline. Combine overlapping triggers in the controlling window, retain work saved during a check for prompt follow-up and back off on repeated failures. Polling must not reset the idle lock timer.

Test a remote save just after a poll, manual refresh before the next poll, return while locked, an offline save followed by reconnect, and locking during a check. Verify no entry transfer starts while locked and measure idle request costs under A23.

### A25 — Warn before saving a known outdated draft

Keep the original entry version ID with the encrypted local draft. If sync accepts a newer version of that entry, update the saved copy without replacing unfinished edits. Show “This entry was changed on another device.” Check again when reopening the draft and at save. No online check is required.

Explain that saving replaces the entire entry, including fields the user did not edit. **Discard my edits and reload** removes the draft and opens the latest local version. **Save anyway** commits the full draft as a new A5 edit with the current client operation time in UTC. Dismissing the warning keeps the draft. Check the acknowledged version in the local save transaction; if another change arrived, warn again. Never overwrite a known deletion.

Test editing notes on a computer while a phone changes the password. Verify both actions, dismissal, lock and reopen, and another update during confirmation. A change unknown at save still follows A5 without manual conflict resolution or field merging.

### A26 — Save an unfinished draft as a new entry after ordinary deletion

If another device deletes the entry being edited, keep the encrypted local draft and show “This entry was deleted on another device.” Replace A25’s overwrite choice with **Save as new** and **Discard**. Dismissal keeps the draft. Discard permanently removes it. Only an explicit save creates an independent entry with a fresh ID. The original ID remains deleted under A5. The new entry may contain information the user previously chose to delete, so never create it automatically.

Use the A7 transaction to save the new entry, queue its creation and remove the draft together. Verify the account, generation and editing authority before commit. Test deletion during an A25 warning, lock and reopen, failed save and retry, and duplicate clicks. Verify one new entry at most and no write to the deleted ID. This is not a recovery path for already-saved losing edits, confirmed vault replacement, device revocation or account deletion.

### A27 — Reset device authentication everywhere after a master-password change

On confirmation, invalidate the initiating device’s enrollment immediately without locking its current session. Never reopen a session that has since locked. Other devices invalidate their enrollments and lock immediately on notice under A42. A disconnected device cannot apply the reset until notified. Preserve saved data, drafts and pending edits everywhere.

The shortcut must be enabled again separately on each device using the new master password followed by a fresh operating-system check. This adds a setup step but prevents continued use of the previous enrollment for unlock or export after notice. Reject late results from the prior enrollment. Test the initiating device, an offline phone returning to service and a lost change confirmation. Reconcile the original outcome; a timeout alone does not establish success. Verify that a delayed duplicate notice cannot invalidate a newer enrollment.

### A28 — Verify the administrator before permanent account deletion

For each deletion, require the administrator to re-enter their own current master password, type the selected account’s username and explicitly confirm an irreversible loss warning. Explain that the server vault will be removed immediately and that devices will wipe local copies, including unsynced work and drafts, on confirmed notice. Independent exports remain untouched. Never request the affected member’s password. Neither an unlocked session nor device authentication substitutes for the administrator’s password.

Typing a visible username helps prevent mistakes but does not prove who is acting. Bind fresh verification to this action and the target’s immutable ID. At commit, verify current administrator authority, the selected identity and the username match before applying A20. Reject stale or reused approval. Test cancellation, wrong password, mismatched username, loss of authority and a replacement account using the same username. None may delete an account.

### A29 — Keep at least one active administrator

After initial setup, reject any disablement, permanent deletion or role removal that would leave no enabled administrator account. An active administrator is an enabled account with the administrator role, not necessarily a signed-in user. Disabled accounts and pending invitations do not count. Meeting A28’s confirmation requirements does not override this rule.

The service must check the resulting state and apply the change in one transaction. If blocked, explain why and leave accounts, authorizations, vaults and deletion markers unchanged. Test each operation against the sole active administrator and race two requests affecting different administrators. At least one must remain active. This prevents accidental removal of all administrators, not loss of their passwords.

### A30 — Create the first administrator and recover administrative access

For initial setup or when no administrator can sign in, the project owner runs a dedicated maintenance command outside the PWA using authorized Cloudflare access. It issues an expiring, single-use administrator invitation, not an active account. Keep the invitation private and out of logs. Do not expose issuance through a public recovery endpoint or introduce a standing emergency code. This procedure depends on the owner retaining Cloudflare access.

Redeeming the invitation creates a separate administrator identity with a new master password and an empty vault. Consume the invitation and create the account in one transaction. Never reset an existing password, transfer vault keys or change existing accounts automatically. Before disabling or deleting the previous administrator, the owner must first demote that account under A32. Recovering inaccessible records requires a usable independent backup, not administrative privileges.

Test first setup and lockout with fictional accounts. Reject expired invitations and ensure concurrent redemptions create only one account. Verify that issuing an invitation does not satisfy A29 and that recovery leaves existing vaults and authorizations unchanged.

### A31 — Only the project owner can grant administrator privileges

To promote an existing member, the project owner runs the maintenance command with authorized Cloudflare access. Confirm the selected account and apply the role change to its immutable ID. Keep the same account, vault and encryption keys. A30’s owner-issued invitation remains the path for initial setup and emergency creation of a new administrator.

Administrators can still manage ordinary invitations and member accounts. The service must not allow promotion through the PWA or its API, including through an ordinary invitation. This requires owner involvement for each promotion but prevents an administrator session from granting that authority to another account. Test that ordinary invitations create members only, that in-app promotion is refused and that the command changes only the intended role. Reject a stale selection if the username has been reused.

### A32 — Require owner demotion before disabling or deleting an administrator

Only the project owner can remove the administrator role using the maintenance command. Enforce A29 in the same transaction. Demotion removes administrative authority immediately but leaves the member account enabled and its vault and keys unchanged. This requires owner intervention but prevents an administrator from removing a peer’s access in the app.

Reject in-app and API requests to demote, disable or delete an administrator. After demotion, disablement or deletion is a separate member action; deletion still requires A28. Recheck both the acting administrator’s authority and the target’s current role at commit. Test a stale session after demotion, a promotion racing deletion and an attempted last-administrator demotion. Rejected actions must not trigger a device wipe.

### A33 — Cancel unused member invitations on demotion

In the same transaction that removes the administrator role under A32, permanently invalidate all unused member invitations issued by that account. Match the issuer’s immutable ID. A rejected demotion changes nothing. Re-promotion never reactivates old links. An active administrator can issue replacements. Leave other issuers’ invitations, A30 owner-issued administrator invitations and existing accounts untouched.

Check authority when issuing an invitation and check validity when committing account creation, not just when opening the link. Test both orders: a member who finishes registration first keeps the account; if demotion commits first, registration fails without creating an account. Test a link opened before demotion, a concurrent invitation request, re-promotion and a refused last-administrator demotion.

### A34 — Register a member without a second approval

An administrator privately sends an expiring, single-use member invitation. Explain vault isolation before acceptance. The recipient chooses a unique username and master password. Successful registration immediately creates an ordinary member account with an empty private vault. No administrator approval follows. Anyone who obtains the link first could use it to register, but it grants neither administrator privileges nor access to existing vaults.

Opening or previewing the link does not consume it. At registration, check expiry, cancellation under A33, unused status and username availability. Consume the invitation and create the account and vault in one transaction. Test a link preview, a username collision, expiry during registration and simultaneous submissions. A failed transaction must not consume the invitation; concurrent submissions must create at most one account. Keep A30 administrator invitations separate.

### A35 — Issue member invitations from an unlocked administrator session

An administrator with an unlocked app and a valid online session can issue an ordinary member invitation without re-entering the master password or completing another device check. The service must verify current administrator authority when issuing the link. Do not queue issuance offline. Someone borrowing an unlocked administrator device could issue an invitation, but the link grants no access to existing vaults or administrator privileges.

Test issuance without a second prompt, a locked app, an expired session and demotion during issuance. Verify that A33 cancels any unused link issued before demotion and that no link is issued afterward. A28 deletion checks and A30 owner-only administrator invitations remain unchanged.

### A36 — Expire ordinary member invitations after 24 hours

Each ordinary member link is single-use and expires exactly 24 hours after issuance by the service. Opening or previewing it neither consumes it nor extends its lifetime. Administrators may cancel unused links manually. An expired or cancelled link requires a new invitation. This limits how long a misplaced link can be used, at the cost of reissuing it if the recipient waits too long. A30 administrator invitations are separate.

Use server time at registration commit, not the recipient’s clock or the time the form opened. Reject registration at or after expiry. Test immediately before and at the deadline, including a form opened earlier. Race cancellation against acceptance: cancellation first prevents registration; registration first consumes the link and later cancellation cannot affect the account.

### A37 — Allow one administrator invitation for 15 minutes

For both first setup and emergency recovery, the owner’s maintenance command issues a single-use administrator invitation that expires 15 minutes after server issuance. Allow at most one outstanding administrator invitation across both purposes. Issuing a replacement and invalidating the prior unused link must commit together. The owner can also cancel the outstanding link through the command. Neither action changes existing accounts or ordinary member invitations.

The shorter window limits exposure of a misplaced administrator link but requires a fresh invitation if registration takes too long. At account creation, check that the invitation is still current, unused and unexpired by server time. Test concurrent issuance, redemption at the expiry boundary, replacement and cancellation racing registration, and failed replacement. Only a successful replacement invalidates an otherwise valid prior link; no later cancellation can undo a completed registration.

### A38 — Keep the vault key during ordinary master-password changes

Generate a separate random vault key on the client for each new account. Protect it locally with a key derived from the master password. For an online password change, require fresh entry of the current password (A13), then encrypt the same vault key under protection derived from the new password. Never send the master password or unencrypted vault key to the service. Commit the new sign-in record and protected key together, rejecting stale changes. Reconcile a lost reply using the original operation ID.

Do not change the vault generation, rewrite entries or upload the vault again. Preserve drafts, queued changes and their original edit times. Apply A27 on confirmation. Verify that a returning phone can sign in with the new password and sync pending edits, that independent backups still open with their own passwords and that interruptions never leave mismatched sign-in and key records.

This avoids re-encrypting every entry but does not invalidate a stolen vault key. Someone with the old protected key and its old password could still recover that same vault key. Distinguish ordinary password changes from emergency key replacement.

### A39 — Migrate to a new account after suspected vault key exposure

Use the existing backup and invitation flows rather than coordinating an in-place key change across offline devices. From a trusted device, export and validate an independently encrypted backup. Check for saved changes missing from the snapshot and unfinished drafts before giving up access to any device. Use a separate trusted browser profile or device (A8) to accept a new invitation, choose a new username and master password, and restore into the empty account. Encrypt the restored records locally under the new account’s fresh vault key. Never import the old key, authorizations or administrator role.

Verify the restored contents and account for missing work before separately requesting permanent deletion of the compromised account under A28–A32. Never delete automatically. The new identity does not recover the old one or undo earlier exposure. Change potentially exposed passwords at the affected services; do not save replacements to the compromised vault.

Test with fictional records, including a change present only on a second device. Verify the destination key is independent, a failed restore leaves the source untouched, and a delayed source deletion notice cannot wipe the destination. Confirm that old device authorizations cannot sync to the new account.

### A40 — Require all three character classes for master passwords

When creating or changing a master password, require 15–128 Unicode code points inclusive, with at least one uppercase letter, one decimal digit and one symbol (punctuation or a Unicode symbol). Accept English and Russian letters, including uppercase Ё, spaces and special characters. Spaces count toward length but do not satisfy the symbol requirement. Allow paste. Do not trim or truncate. Reject common weak passwords using a local blocklist and show a local strength indicator. Never transmit the password for checking. Do not require periodic changes.

Explain each missing requirement in English and Russian. A long letters-only passphrase will be rejected; meeting the three requirements does not guarantee strength. Apply these checks when setting a master password and, under A41, when creating an encrypted backup. Do not apply them to existing unlocks, stored credentials or the website password generator. Test 14, 15, 128 and 129 characters, each missing class, a space instead of punctuation, pasted Cyrillic input and a blocklisted value that meets all other rules.

### A41 — Apply A40 to new encrypted backup passwords

For each encrypted JSON export, ask the user to choose an independent file password and enter it twice. Apply A40’s length, character, paste, local blocklist and strength indicator rules offline. Require matching entries before creating the file. The extra entry helps catch typing mistakes. It does not replace fresh export authorization under A13. Plaintext export keeps its existing warning and verification requirements.

For validation or restore, use the file’s original password and format rules. Never reject a previously supported file because its password fails today’s creation policy. Test offline export with mismatched entries, missing character classes and a blocklisted value. Verify no file is produced on failure, a valid export opens offline, and an older file with a now-disallowed password still validates and can be restored online.

### A42 — Lock other devices on confirmed master-password change

When another installation receives authoritative notice of a newer password version for its account, hide secrets and lock all its windows immediately. Stop ordinary sync, invalidate the old device shortcut and preserve the encrypted vault, drafts and queued edits. Persist the requirement to sign in online with the new master password before allowing unlock, viewing, editing, export or ordinary sync. Losing connectivity again or restarting must not restore access. The user may have to wait for connectivity, but no pending work is discarded.

After successful sign-in, check current authorization and vault generation before resuming. Keep device authentication off until explicitly enrolled again. Ignore stale notices for a version already authenticated. A timeout or expired session alone is not confirmation. Test notice during editing and export, a delayed unlock result, restarting offline after notice and signing in with queued edits. Verify that the initiating session remains unlocked under A27 and that a duplicate notice cannot lock a freshly authenticated device.

### A43 — Lock immediately if a master-password change has an unknown outcome

If the change may have reached the service but its result is unknown, lock the initiating installation immediately, without waiting for the idle timeout. Hide secrets, preserve encrypted data, drafts and pending edits, and pause ordinary sync. Block local unlock, including device authentication, and export until the service confirms the outcome. Persist this restriction across restarts. Explain that reconnecting is required. This can temporarily prevent offline access. A failure known to occur before submission does not trigger this rule.

On reconnect, check the original account-scoped operation without submitting another password change. A missing reply or record is not proof of failure. Require a definitive outcome that rules out a delayed commit before reporting failure. Explain whether the change took effect without displaying either password. Never unlock automatically. Apply A27 if successful; a confirmed failure alone does not invalidate enrollment. Respect newer password changes, revocation and account status before allowing access.

Test losing the response before and after commit, restarting offline, a late device check and duplicate replies. Verify no automatic unlock or loss of queued work. A27’s uninterrupted success case remains unlocked; A17’s read-only access applies only to uncertain restores.

## Open Questions

- Which target environments can support optional device authentication after an offline restart?
