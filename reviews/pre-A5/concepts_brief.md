# PwdMngr — private offline vaults for a family

* **Author:** Hermes, for Nikolay Bobrovskiy
* **Date:** 2026-12-19
* **Status:** [Round-two baseline](reviews/round2/concepts_brief.md) preserved. The owner settled B1–B3, B5–B8 and B12 after review. The revised policies have not been independently reviewed or implemented.
* **Round two:** [Reviewed scope](feature_concept_v2.md) · [Findings and verification](reviews/round2/manifest.json) · [Design](reviews/round2/D.md) · [Zoom out](reviews/round2/Z.md) · [Readiness](reviews/round2/I.md) · [Codebase](reviews/round2/C.md) · [Comprehension](reviews/round2/U.md) · [Structure](reviews/round2/S.md)
* **Round one:** [Scope](feature_concept.md) · [Original brief](reviews/round1/concepts_brief.md) · [Manifest](reviews/round1/manifest.json)

## Overview

Each family member gets a private vault, not a shared household collection. On a phone or computer they can unlock, find and change records without a connection. When devices reconnect, a conflict in one password must not lose either version or delay other records. A backup can rebuild the data but cannot recover a forgotten master password. Search and copy work offline after unlock. Backup reminders track saved changes, not drafts. Changing the master password requires a connection; complete lockout requires a new account and a usable backup. A confirmed restore replaces this vault on every device, discarding drafts and saved but unsynced changes outside the selected backup.

The reason to build this instead of adopting another vault is the combination of offline editing, explicit conflict handling, an installable bilingual PWA and AK0. The cost is taking responsibility for secure updates and recovery. The first demonstration should use invented entries, not family secrets.

## Analysis

### Round two — decisions and design checks

Each group takes the highest severity of its source findings. IDs in this section refer only to round two. A blocker can be a test required before real use, not a question for the owner. Nothing below removes confirmed scope.

#### B1 · Owner decision — Discard old local work on confirmed restore (D2 Z2 I2 S1 U2)

**Confirmed after review:** The selected backup is the entire replacement. On confirmation, each device discards all prior-generation drafts, unsynced edits, creations, deletions and queued uploads for this vault. A disconnected device does so when it learns of the successful replacement, before uploading. No export prompt, retained copy, merge or replay. A change present only on an offline device may be permanently lost.

**Recommended warning before restore:** “This replaces your vault on all devices. Drafts and unsynced changes not in this backup will be lost, including on devices currently offline.” Failed or uncertain restores do not clear local work. Backups still include locally saved unsynced changes and unresolved versions. A master password change alone preserves pending edits.

#### B2 · Owner decision — Trust the owner to publish the PWA (D1)

**Confirmed:** Family members trust the project owner as developer and sole production publisher. Account administration alone grants no access to vault contents. Cloudflare stores vault contents only in encrypted form. The app handles plaintext after unlock, so the family relies on the publisher to deliver trusted updates. No third-party analytics, advertising or externally hosted executable scripts. Bundle dependencies with the app. Verify deployment permissions and script sources before release.

#### B3 · Owner decision — Keep client diagnostics local (C1 C4)

**Confirmed:** Client diagnostics stay on the device. No automatic uploads or remote diagnostic service. Show the app version, last successful sync, pending change count and current sync status. Explain errors in the selected language. Where a technical error code is available, offer Copy so the user can share just that code manually.

Server logs may contain only technical error codes, operation types, timestamps, durations and short-lived request IDs. Never log credentials, authentication tokens, vault contents, generated passwords, searches, backups, card images or recognized text. Verify these limits across app and hosting logs, including failure paths. Define log access and retention in the technical design.

#### B4 · Blocker — Resolve uncertain changes before destructive cleanup (D4 I1 I3 C3)

**Design check.** Show success, failure and “Checking whether the change finished” separately. After a lost response, recover the original outcome before retrying. Validate first and activate the entire replacement at once. Reject stale uploads at commit. A failed or uncertain restore must not clear drafts or saved changes. A password change alone must preserve saved edits. Interrupt both operations before and after the service commits, restart the initiating device and roll back the app. Neither a confirmed replacement nor a confirmed password change may be undone by that rollback.

#### B5 · Owner decision — Restart reminders after restore (D6 Z3 I7 C5 S4)

**Confirmed:** A successful restore, including import into a fresh vault, counts the imported data as backed up, not as a new export. Clear any snooze and start a fresh seven-day cycle at the confirmed restore time. Remind only if later saved changes remain uncovered. Show the backup’s original creation date and the restore date separately in Settings. Ignore confirmations from prior accounts or vault generations. Failed or uncertain restores do not reset reminders.

One snapshot must cover all saved changes on the device to clear its reminder. Do not combine incomplete files or use their dates as proof. Explain why a phone with an uncovered edit still needs a backup. Test delayed confirmations, simultaneous exports and an edit between export and confirmation. Unknown coverage must not clear a reminder.

#### B6 · Owner decision — Preserve recovery through upgrades (I4 I5 S5)

**Confirmed — backup files:** Every encrypted and plaintext backup carries an explicit format version. Each release must import all previously released formats, automatically converting older data to the current structure. Validate the entire import before replacing any data. Invalid, damaged or unsupported files and wrong passwords leave the current vault untouched. If a file uses a newer unsupported format, prompt the user to update the app.

**Confirmed — outdated installations:** If the service requires a newer sync format, keep local unlock, reading, editing and backup export available. Pause sync and show a non-blocking localized warning: “Update required to resume synchronization.” Preserve pending edits and encrypted drafts across the update. Resume sync automatically once compatible and authorized, checking for a confirmed vault replacement under B1 before uploading anything.

**Design checks:** Restore examples of each released format into a fresh account with banks and unresolved conflicts intact. Interrupt an upgrade with drafts and pending edits, and test mixed versions and rollback.

#### B7 · Owner decision — Resolve a late edit without undoing a deletion (D5 Z6 I6 U1 S3)

**Confirmed:** During ordinary sync, a previously unseen offline edit arriving after a deletion won a conflict creates a new conflict. Keep the entry out of the normal list. Show the edit in the conflict screen until the user recovers the edited entry or confirms deletion. Retrying the same edit must not recreate the conflict, even after resolution. Unrelated entries continue syncing. After a confirmed full restore, B1 applies instead: discard edits from the replaced vault without creating conflicts.

**Design checks:** Keep conflict data separate from queued requests, round-trip both backup formats and test retries before and after resolution. Reuse CalCalc scheduling only where appropriate. Bound replay and specify when old deletion records can safely be retired.

#### B8 · Owner decision — Separate device revocation, disablement and deletion (S2 U3)

**Confirmed — device revocation:** The server immediately blocks sync for the revoked device. Offline access may continue until the app receives explicit confirmation of revocation for that device and account. Then immediately lock, disable offline and biometric unlock, and wipe that account’s app-held local vault, pending edits, drafts, sync queue, local keys and sign-in state. No export or recovery copy. Unsynced changes on that device are permanently lost. Other devices, the server vault and independently exported files are unaffected. Fresh online sign-in with the master password is required to download the vault again before use or export. This is not a guaranteed remote erase.

**Design checks:** Never infer revocation from network failure, expired sign-in or a password change. If cleanup is interrupted, keep the vault inaccessible and finish cleanup on restart. Test that an old session cannot upload after revocation.

**Confirmed — temporary account disablement:** Immediately block sign-in and sync on all devices for that account. Each device locks the vault when it receives confirmation of disablement and blocks offline and biometric unlock. Preserve encrypted local data, drafts and pending edits. Once the administrator re-enables the account, require fresh online authentication on each device before restoring access. Re-enabling the account does not undo a separate device revocation.

**Confirmed — permanent account deletion:** The administrator must type the username to confirm. Immediately invalidate all sessions and device authorizations and permanently remove the account and encrypted vault from the active server database. No grace period, recycle bin or administrator recovery. Each device wipes all app-held data for that account, including drafts and unsynced edits, when it receives confirmation of deletion. Offline devices cannot do this before receiving notice. Independently exported files are unaffected. Reusing the username creates a new account identity; old authorizations cannot connect to it. Account administration never grants access to vault contents.

**Design check:** Verify that an offline device can receive authoritative deletion notice after its session is invalidated. Bind cleanup to the deleted identity, never just the username. An expired session or network failure alone must not trigger a wipe.

#### B9 · Major — Make failures actionable in both languages (C2 C6 U5)

**Recommendation:** Show last successful sync, pending work, whether a save succeeded and the next safe action even offline. Distinguish conflicts, replacement, revoked access, required sign-in, service outage, local storage failure, denied permission, unsupported capture and incomplete scans. Test English and Russian messages without storing the scanned text.

#### B10 · Major — Size the service for bursts, not averages (D3 D8)

**Design check:** Specify supported usage before launch. Include abandoned accounts, multiple devices, unresolved versions, coverage records and space for staging restores. Measure concurrent reconnects, throttling, storage and request costs. Keep local unlock, read and export available during outages. Never label rejected uploads as synced.

#### B11 · Major — Prove the AK0 path on the intended devices (D7 Z4 Z7 S6)

**Design check:** Identify the family’s actual phone and desktop targets. Demonstrate sign-in, offline save, reconnect and replacement using synthetic data on the intended host. Test installed and updated clients, storage pressure and app switching. Measure both recognition scripts offline on the weakest phone. Stage scanning after manual entry without dropping it. Verify biometrics separately; retain master-password access. Neither reference project establishes production fit.

#### B12 · Owner decision — Return safely from a brief app switch (S7)

**Confirmed:** Hide sensitive content immediately on leaving the app and stop camera capture. If the vault remains unlocked, return to the same screen without another unlock, preserve unfinished edits and mask all previously revealed secrets. Restart the camera only on explicit request. Accept a selected photo for recognition only if the vault stayed unlocked throughout the picker visit.

If the timeout expires, require unlock before showing the editor. Keep ordinary encrypted drafts, but discard temporary images and unconfirmed recognition results. Ignore photo selections and scan results that arrive after a lock, even if the user has since unlocked. Test delayed results and generator previews against these rules.

#### B13 · Major — Justify ownership of the vault (Z1)

**Recommendation:** Compare the actual offline edit, isolated account and backup recovery workflow with an existing manager. AK0 remains a project constraint. This comparison does not authorize replacing it or cutting functionality.

#### B14 · Nit — Explain privacy choices without extra settings (Z5 U4)

Explain note visibility and search at creation in both languages. Test that secure text never appears in previews or results. Retain the requested themes, generator switches and meter. Evaluate an established strength estimator; remembering settings remains optional.

### Round one — retained analysis and subsequent owner decisions

The analysis combines round-one recommendations with later decisions marked **Confirmed**. Only approved behavior belongs to the product scope. A blocker is a design obligation before trusting the app with real data, not a defect observed in running software. Each group carries its highest reviewer severity. IDs point to the original reports below.

### R1 · Blocker — Replacement must happen all at once (D1 I1 C2 S1 U6)

A phone starts uploading before a laptop restores a backup. The phone's request finishes afterwards. Checking only at the start of sync would let old data return. Validate the entire file locally, stage the encrypted replacement separately and activate it in a single committed switch. Check the current generation on every write at commit, including retries. If connectivity drops during activation, show “Checking whether restore finished”, then check the original operation's outcome before retrying. Never infer failure from missing confirmation.

Warn about loss on all devices before confirmation. On reconnect apply B1: discard old local work only when replacement is confirmed. Test interrupted staging, lost confirmation, a delayed write and a second restore. Proposed simplification: require connectivity to publish a replacement, not to read or export local data.

### R2 · Blocker — Separate sign-in, unlock and recovery (D2 Z4 I5 S2 U1 U5)

An invitation grants account creation, not entry access. Explain isolation before acceptance. Pass a single-use link privately; expired or used links need a new invitation. Specify what verifies account identity, what unlocks the local vault, and what authorizes each device to sync. Use established libraries and a reviewed authentication design. Document what the service learns and who can publish the PWA: encrypting stored data does not protect an unlocked vault from untrusted client updates.

**Confirmed:** Change the master password online only. After confirmation the initiating device continues working. Other devices may still unlock an offline copy with the old password until reconnecting; require sign-in with the new password before sync and retain pending edits. Existing backups keep their independent passwords.

After complete lockout, the administrator issues a new invitation. The member creates a separate account and master password and imports the backup, supplying its own password if encrypted. The old account remains untouched unless the administrator explicitly disables or deletes it. Neither action grants access to its contents.

**Review recommendation:** Test that revoked devices stay revoked after service recovery. Prove master-password access first; optional biometrics must never be the sole recovery path.

### R3 · Blocker — Preserve competing edits (I2 D3 Z3 S3)

[CalCalc's design](../CalCalc/docs/designs/calcalc.md#L441) chooses the latest edit and favors deletion (lines 441–456). Reuse its queue and retry ideas, not those rules. One component should track which version each edit began from. Preserve competing versions, including a deletion against an edit, until the user resolves them. Sync the decision and ignore identical retries. Test arrival in either order and a third device editing during resolution. Retire obsolete records only when a returning old client must refresh before it can restore a deleted entry. Preserve unsent work through that refresh.

### R4 · Blocker — Keep older clients from damaging newer data (I3 S4)

Version local storage, sync messages, encrypted entries and backups independently. An incompatible cached app should pause sync with an update message and preserve its queue. Test old and new clients together and roll back the app after a new-format write. If the older version cannot preserve that write, keep sync paused and correct the newer version instead of reverting data.

### R5 · Blocker — Keep private data out of diagnostics (C1)

Apply B3 across the browser, AK0 and host. Exclude even encrypted entry contents and persistent account or device IDs. Trigger failures using distinctive synthetic records and verify that none appear in logs, crash reports or traces.

### R6 · Major — Prove the AK0 and Cloudflare boundary (D5 Z2 I6 S5 D4)

[CalCalc](../CalCalc/README.md) uses a native service and browser WebAssembly; [FrangipaniMenu](../FrangipaniMenu/wrangler.jsonc) demonstrates hosting configuration. Neither proves this combination. Pin the AK0 version and test AK0 ownership of vault rules and sync decisions, with narrow adapters for the browser, established cryptographic libraries and Cloudflare storage. Do not silently substitute another language for the application.

Before choosing the final host layout, demonstrate an encrypted write and read, a conditional generation switch and rollback with synthetic data. Measure requests, CPU, rows read/written and bytes stored during a restore plus simultaneous reconnects. Bound batches, slow retries and keep local changes visibly pending on quota failures. No deployed proof or free-tier capacity measurement was performed in this review.

### R7 · Major — Lock before redisplaying content (D6 S6 U7)

Recheck elapsed time before rendering on resume, not just with a timer. Test app-switcher previews, screen lock and storage loss on target devices. Request persistent storage where available and show when edits exist only locally. Use one hide/lock policy for previews, revealed fields and capture. Discard late recognition results.

**Confirmed:** Automatically keep unfinished ordinary edits as encrypted local drafts. Hide immediately, resume after unlock, and delete on Save or Cancel. Never sync or export drafts. Discard temporary card images and unconfirmed recognition results on lock or cancellation. On confirmed replacement, delete all drafts for that vault on each device when it learns of the restore, without export or recovery. A failed or uncertain restore does not clear drafts. Saved but unsent entries are not drafts.

### R8 · Major — A backup must say what it includes (I4 S4 Z3 U9 C4)

**Confirmed:** Both formats capture the complete saved local vault, including banks, unsent edits and all unresolved versions with deletion choices. Preserve conflicts as unresolved data, not upload requests. Exclude drafts, account credentials, sessions, invitations, device permissions and sync queues. Warn when the snapshot may lack changes from other devices.

**Review recommendation:** Default to encrypted export. Keep the format independent of language and storage. Reject unsupported versions, broken bank links, damaged files and wrong passwords before changing anything. Test both formats on a clean device. Distinguish starting a download from verifying a readable backup.

**Confirmed:** Use no push notifications or background services for reminders. Show a non-blocking in-app reminder if saved changes remain uncovered and seven days have elapsed since the last confirmed backup. Until the first confirmed export, count from the restore time for a restored vault (B5), or the first saved entry for a new vault. No changes means no reminder. **Back up now** opens export. **Remind me later** postpones for one week. After export ask whether the file was saved. Starting a download is not confirmation, and confirmation is not a restore test. Show the last confirmed backup date in Settings. Sync backup status, but clear another device’s reminder only if that snapshot includes all its saved changes. For example, a laptop backup cannot clear a phone reminder for an offline edit absent from the file.

### R9 · Major — Keep scanning separate from manual entry (D7 Z5 C6)

Test local recognition with synthetic front/back images in both scripts in airplane mode on the weakest supported phone. Measure download size, decoded image size, peak memory and latency. Compare a bundled recognizer with manual entry; do not send photos to a remote service. Show localized reasons for missing camera access, unavailable recognition and partial results. A failed scan must not prevent editing the form.

### R10 · Major — Make records useful after unlocking (U2 U3 U4 U8 Z6 S7)

**Confirmed:** Put live search at the top. Filter by type, list favorites first with alphabetical ordering, and show recent entries separately. Search locally after unlock, offline and case-insensitively in English and Russian. Match titles, usernames, email addresses, website domains, bank names, simple-note text and the last four digits of payment cards. Never match passwords, PINs, CVVs, stored code values or secure-note bodies. Provide separate Copy and Reveal actions per relevant field. Copy passwords without revealing them, open website URLs directly and hide sensitive values again on leaving the entry.

**Review recommendation:** Explain the two note types at creation. Use a door code as an example. Keep display preferences available before unlock.

### R11 · Major — Explain failed sync without seeing secrets (C3 C4 C5)

Show pending count, oldest pending change, last successful sync and the reason progress stopped. Distinguish local storage trouble, failed unlock, failed sign-in, revoked sync, conflicts and temporary service errors. Use short-lived operation references and local-only unlock diagnostics. For family-scale support, start with a short outage guide, a named operator and a fixture-only sync check. Define alert thresholds for errors, latency and quota pressure after measuring typical behavior; show app and service versions.

### R12 · Major — Justify long-term ownership (Z1)

Compare the complete offline edit, reconnect and recovery flow with an existing manager before using real secrets. If an existing tool meets the household need and AK0 is primarily a learning goal, a synthetic-data project avoids taking on production security maintenance. This is a comparison, not a decision to drop the requested product.

## Goals vs. Non-Goals

**Confirmed goals.** AK0, Cloudflare free tier, installable PWA, offline read/write and two-way sync. Private client-encrypted vaults; admin-issued expiring single-use invitations; unique username and master password on new devices. Never store the master password. List devices, revoke sync immediately and wipe the affected local vault when the app learns of revocation (B8). Manual and offline unlock, optional supported biometrics, immediate hiding, configurable per-device lock after five minutes idle or one minute in background.

| Entry | Fields and behavior |
|---|---|
| Website login | Title, URL, username, email, password, notes |
| Payment card | Title, bank from personal synced and backed-up list, cardholder, number, expiration, CVV, PIN, notes |
| Password | Title, optional username, password, notes |
| Secure note | Title and multiline text; title-only list and search, explicit reveal |
| Code | Title, code, notes |
| Passport | Title, number, type, issuing country, issuing authority, issuing authority code, issue date, expiration date, place of birth |
| Simple note | Title and multiline text; preview, immediate display on opening, title and body search |

Both notes require unlock and encryption. Offline camera/photo recognition on either side suggests card number, holder, expiration and bank from the user's list in Latin or Cyrillic. Partial results are editable; uncertain fields stay blank. Explicit save, manual CVV/PIN, no upload or app retention of images.

Sync independent entries while preserving conflicting versions for manual resolution. Apply the seven-day reminder and snapshot coverage rules in R8. Export JSON with a separate password requested per encrypted export or as plaintext with a warning. Restore either format as full replacement, including into a fresh vault. A new generation prevents stale uploads. Discard old unsynced work and drafts on every device under B1; retain the data included in the imported snapshot.

Confirmed scope includes online-only password changes and fresh-account recovery (R2), encrypted local drafts (R7), complete local backups (R8), and offline search, favorites, recent entries and field actions (R10).

English/Russian throughout, offline, automatic device language and manual override, localized dates and messages. User text and backup schema do not change with language. Light and Dark with System default, instant per-device switching before unlock and across all screens. Shared CSS variables, one file per theme.

**Password generator — required.** Use the supplied dialog as the reference: adjustable length (15 shown), independent switches for lowercase `a–z`, uppercase `A–Z`, digits `0–9`, special characters (examples `!@#$%`) and excluding lookalikes (`1`, `l`, `I`, `0`, `O`). All switches are on in the reference. Show the candidate, a five-segment strength meter with a localized rating, and Generate, Use and Cancel actions.

**Proposed behavior:** Use those settings as defaults. Generate offline on the device using a cryptographically secure random source from the Website login and Password editors. Include at least one character from each enabled group, apply exclusions throughout and reject impossible settings. Generate replaces the preview. Use fills the editable password field without saving the entry; Cancel leaves it untouched. Discard unused previews on lock. Do not retain a generator history. The example symbols are not an exhaustive list.

**Non-goals:** Shared items, admin reading access, public signup, email or external identity services, server recovery of a lost master password, merging restores, automatic field merging, permanent version history and remote card recognition. Browser extensions and automatic form filling are outside the initial release. Tags and custom fields remain optional ideas, not requirements.

## Alternatives Weighed

| Alternative | Disposition and trade-off |
|---|---|
| Shared household store or administrator recovery | Owner excluded: violates individual isolation. Recovery depends on a usable backup if all devices are locked. |
| Keep encrypted data on a revoked device after notice | Owner rejected: wipe that local vault even if it contains the only copy of unsynced edits. |
| Separate client distribution to remove trust in the publisher | Not selected: the family trusts the owner to publish updates. This does not grant account administrators access to vault contents. |
| Merge, replay, or offer to export the old local copy after restore | Owner rejected: successful replacement discards old drafts and unsynced data without a recovery copy. |
| Choose by time or prefer deletion | Incompatible with approved manual conflict resolution; simpler but can lose the working password. |
| Remote card recognition | Owner excluded: images must remain local, including offline. This shifts processing to the phone. |
| Existing vault instead of custom development | Reviewer comparison, not selected. Could lower maintenance; exact fit unverified. |
| Port the whole native server unchanged | Not assumed feasible. Testing a narrow AK0/host boundary first reduces commitment to an unproven runtime. |
| Require full sync or conflict resolution before export | Rejected: would prevent offline rescue. Include all locally saved versions instead. |
| Clear ordinary drafts on lock or keep them after replacement | Rejected: locking pauses editing; a successful restore replaces the vault and deletes its drafts. |
| Queue master password changes offline | Rejected: an online confirmation is required. Ordinary entry edits still work offline. |

## Key Decisions & Staging for Next Steps

**Decisions after review:** B12 preserves edits but masks secrets and stops the camera on app switches. B8 distinguishes temporary disablement (preserve data), revocation (wipe one device on notice) and permanent deletion (remove the server vault and wipe all devices on notice). B7 preserves unseen late edits as conflicts during ordinary sync only. B6 confirms backward compatibility with earlier backups and local use while sync awaits an update. B4 remains a design check. B1 supersedes the earlier export-before-discard proposal. B2 requires owner-only production deployment and excludes third-party analytics, ads and external scripts. B3 keeps client diagnostics local and limits server logs to technical fields. B5 resets the reminder cycle on successful restore without changing the backup creation date.

**Suggested sequence, not authorization:*** (1) Define trust, diagnostics and data-loss tests. (2) Prove AK0 and Cloudflare with synthetic two-device sync, replacement and rollback. (3) Rehearse both backup formats, fresh enrollment, revocation and mixed client versions. (4) Exercise the seven forms, both languages, themes, mobile locking, optional biometrics and offline card capture. Obtain independent security review before real family data. No production service or device was exercised.

**Round-one reports:** [Design](reviews/round1/D.md) · [Zoom out](reviews/round1/Z.md) · [Readiness](reviews/round1/I.md) · [Codebase](reviews/round1/C.md) · [Comprehension](reviews/round1/U.md) · [Structure](reviews/round1/S.md). R headings use round-one IDs; B headings use round-two IDs.
