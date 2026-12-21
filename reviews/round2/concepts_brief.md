# PwdMngr — private offline vaults for a family

* **Author:** Hermes, for Nikolay Bobrovskiy
* **Date:** 2026-12-19
* **Status:** Round two complete. Open decisions below are recommendations, not approvals. Neither deployment nor device behavior has been tested.
* **Round two:** [Reviewed scope](feature_concept_v2.md) · [Findings and verification](reviews/round2/manifest.json) · [Design](reviews/round2/D.md) · [Zoom out](reviews/round2/Z.md) · [Readiness](reviews/round2/I.md) · [Codebase](reviews/round2/C.md) · [Comprehension](reviews/round2/U.md) · [Structure](reviews/round2/S.md)
* **Round one:** [Scope](feature_concept.md) · [Original brief](reviews/round1/concepts_brief.md) · [Manifest](reviews/round1/manifest.json)

## Overview

Each family member gets a private vault, not a shared household collection. On a phone or computer they can unlock, find and change records without a connection. When devices reconnect, a conflict in one password must not lose either version or delay other records. A backup can rebuild the data but cannot recover a forgotten master password. Search and copy work offline after unlock. Backup reminders track saved changes, not drafts. Changing the master password requires a connection; complete lockout requires a new account and a usable backup.

The reason to build this instead of adopting another vault is the combination of offline editing, explicit conflict handling, an installable bilingual PWA and AK0. The cost is taking responsibility for secure updates and recovery. The first demonstration should use invented entries, not family secrets.

## Analysis

### Round two — decisions and design checks

Each group takes the highest severity of its source findings. IDs in this section refer only to round two. A blocker can be a test required before real use, not a question for the owner. Nothing below removes confirmed scope.

#### B1 · Blocker — Protect the only saved copy after restore (D2 Z2 I2 S1 U2)

**Open decision.** A phone saved a new website password offline. A laptop replaced the vault. On reconnect the phone cannot upload that password, but dismissing a dialog is not permission to erase it. Before replacement, explain which devices and changes are affected. Offer export before discard.

**Recommendation:** Once replacement is confirmed, delete the old drafts as agreed. Keep old saved work encrypted, read-only and separate from the restored vault. Let the member use the restored vault without waiting for export. Allow local export after unlocking the old copy, independent of sync sign-in. Retain it through dismissal, cancellation, failure, restart and successful export until explicit discard. This costs local space and retains sensitive material longer. Never merge or upload the old copy. Test both orders of password change and replacement.

#### B2 · Blocker — Identify who can publish a trusted client (D1)

**Open decision.** The administrator cannot read other vaults through account controls or stored records. Someone who can change the app delivered to the browser has a different power: the app sees data after unlock. Recommend explicitly trusting the release publisher and protecting the release process. If the publisher must also be excluded, require a separately verifiable delivery method before release.

#### B3 · Blocker — Keep diagnostics private (C1 C4)

**Open decision.** Recommend no automatic client diagnostic uploads. If sharing is needed, let the user preview a report limited to approved status fields. Define who may read it and for how long. Exclude credentials, generated values, searches, vault contents, backup data, card images and recognition output. Test that a short-lived request reference and aggregate outcomes distinguish service errors, quota limits and rejected stale changes without recording private data.

#### B4 · Blocker — Resolve uncertain changes before destructive cleanup (D4 I1 I3 C3)

**Design check.** Show success, failure and “Checking whether the change finished” separately. After a lost response, recover the original outcome before retrying. Validate first and activate the entire replacement at once. Reject stale uploads at commit. A failed or uncertain restore must not clear drafts. A password change alone must preserve saved edits. Interrupt both operations before and after the service commits, restart the initiating device and roll back the app. Neither a confirmed replacement nor a confirmed password change may be undone by that rollback.

#### B5 · Major — Prove what a backup covers (D6 Z3 I7 C5 S4)

**Confirmed:** One snapshot must cover all saved changes on the device to clear its reminder. Do not combine incomplete files or use their dates as proof. Explain why a phone with an uncovered edit still needs a backup. **Open:** Recommend starting a fresh seven-day cycle after replacement or new-account import, resetting the displayed date and snooze rather than treating import as a new export. Test delayed confirmations, simultaneous exports, an edit between export and confirmation, and stale account or generation status. Unknown coverage must not clear a reminder.

#### B6 · Major — Preserve recovery through upgrades (I4 I5 S5)

**Open:** Recommend importing every previously released backup version in both formats. Reject unsupported or invalid files before changing the vault. Let an incompatible installed app keep local access and export while pausing sync with an update prompt. **Check:** Restore old examples into a fresh account with banks and unresolved conflicts intact. Interrupt an upgrade with drafts and pending edits, and test mixed versions and rollback.

#### B7 · Major — Resolve a late edit without undoing a deletion (D5 Z6 I6 U1 S3)

**Open:** If another saved edit arrives after a deletion won a conflict, recommend presenting that new edit against the deletion for explicit resolution. Never restore the entry silently. Show competing versions or the deletion choice and retain them until the user decides. **Check:** Keep conflict data separate from queued requests, round-trip both formats, and verify unrelated entries progress. Reuse CalCalc scheduling only where appropriate. Bound replay and specify when old deletion records can safely be retired.

#### B8 · Major — Separate local access from permission to sync (S2 U3)

**Open:** Specify whether a revoked device or disabled or deleted account retains local read and export after reconnect. Do not promise remote erasure. Explain that offline unlock is not permission to sync and that restoring a backup into a new account never recovers the old identity. Test reauthentication with pending edits.

#### B9 · Major — Make failures actionable in both languages (C2 C6 U5)

**Recommendation:** Show last successful sync, pending work, whether a save succeeded and the next safe action even offline. Distinguish conflicts, replacement, revoked access, required sign-in, service outage, local storage failure, denied permission, unsupported capture and incomplete scans. Test English and Russian messages without storing the scanned text.

#### B10 · Major — Size the service for bursts, not averages (D3 D8)

**Design check:** Specify supported usage before launch. Include abandoned accounts, multiple devices, unresolved versions, coverage records and space for staging restores. Measure concurrent reconnects, throttling, storage and request costs. Keep local unlock, read and export available during outages. Never label rejected uploads as synced.

#### B11 · Major — Prove the AK0 path on the intended devices (D7 Z4 Z7 S6)

**Design check:** Identify the family’s actual phone and desktop targets. Demonstrate sign-in, offline save, reconnect and replacement using synthetic data on the intended host. Test installed and updated clients, storage pressure and app switching. Measure both recognition scripts offline on the weakest phone. Stage scanning after manual entry without dropping it. Verify biometrics separately; retain master-password access. Neither reference project establishes production fit.

#### B12 · Major — Return safely from a brief app switch (S7)

**Open:** Recommend returning to the editor with previously revealed fields masked and camera capture stopped, even before the lock timeout. Handle returning from the system photo picker separately. Test late scan results and generator previews against the confirmed encrypted draft rules.

#### B13 · Major — Justify ownership of the vault (Z1)

**Recommendation:** Compare the actual offline edit, isolated account and backup recovery workflow with an existing manager. AK0 remains a project constraint. This comparison does not authorize replacing it or cutting functionality.

#### B14 · Nit — Explain privacy choices without extra settings (Z5 U4)

Explain note visibility and search at creation in both languages. Test that secure text never appears in previews or results. Retain the requested themes, generator switches and meter. Evaluate an established strength estimator; remembering settings remains optional.

### Round one — retained analysis and subsequent owner decisions

The analysis combines round-one recommendations with later decisions marked **Confirmed**. Only approved behavior belongs to the product scope. A blocker is a design obligation before trusting the app with real data, not a defect observed in running software. Each group carries its highest reviewer severity. IDs point to the original reports below.

### R1 · Blocker — Replacement must happen all at once (D1 I1 C2 S1 U6)

A phone starts uploading before a laptop restores a backup. The phone's request finishes afterwards. Checking only at the start of sync would let old data return. Validate the entire file locally, stage the encrypted replacement separately and activate it in a single committed switch. Check the current generation on every write at commit, including retries. If connectivity drops during activation, show “Checking whether restore finished”, then check the original operation's outcome before retrying. Never infer failure from missing confirmation.

Show the backup date, item count and effect on other devices before confirmation. On reconnect say “This vault was replaced on another device. Your saved but unsent changes have not been uploaded.” Offer export of saved but unsent records before explicit discard; postponing keeps the old copy isolated, not eligible to sync. Test interrupted staging, lost confirmation, a delayed write and a second restore. Proposed simplification: require connectivity to publish a replacement, not to read or export local data.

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

Define a short list of permitted diagnostic fields across browser, AK0, host and support exports. Exclude secrets, tokens, images, recognized text, backups, entry contents including ciphertext, and persistent account or device IDs. Set access and retention limits. Trigger failures using distinctive synthetic records and verify that none appear in logs, crash reports or traces.

### R6 · Major — Prove the AK0 and Cloudflare boundary (D5 Z2 I6 S5 D4)

[CalCalc](../CalCalc/README.md) uses a native service and browser WebAssembly; [FrangipaniMenu](../FrangipaniMenu/wrangler.jsonc) demonstrates hosting configuration. Neither proves this combination. Pin the AK0 version and test AK0 ownership of vault rules and sync decisions, with narrow adapters for the browser, established cryptographic libraries and Cloudflare storage. Do not silently substitute another language for the application.

Before choosing the final host layout, demonstrate an encrypted write and read, a conditional generation switch and rollback with synthetic data. Measure requests, CPU, rows read/written and bytes stored during a restore plus simultaneous reconnects. Bound batches, slow retries and keep local changes visibly pending on quota failures. No deployed proof or free-tier capacity measurement was performed in this review.

### R7 · Major — Lock before redisplaying content (D6 S6 U7)

Recheck elapsed time before rendering on resume, not just with a timer. Test app-switcher previews, screen lock and storage loss on target devices. Request persistent storage where available and show when edits exist only locally. Use one hide/lock policy for previews, revealed fields and capture. Discard late recognition results.

**Confirmed:** Automatically keep unfinished ordinary edits as encrypted local drafts. Hide immediately, resume after unlock, and delete on Save or Cancel. Never sync or export drafts. Discard temporary card images and unconfirmed recognition results on lock or cancellation. On confirmed replacement, delete all drafts for that vault on each device when it learns of the restore, without export or recovery. A failed or uncertain restore does not clear drafts. Saved but unsent entries are not drafts.

### R8 · Major — A backup must say what it includes (I4 S4 Z3 U9 C4)

**Confirmed:** Both formats capture the complete saved local vault, including banks, unsent edits and all unresolved versions with deletion choices. Preserve conflicts as unresolved data, not upload requests. Exclude drafts, account credentials, sessions, invitations, device permissions and sync queues. Warn when the snapshot may lack changes from other devices.

**Review recommendation:** Default to encrypted export. Keep the format independent of language and storage. Reject unsupported versions, broken bank links, damaged files and wrong passwords before changing anything. Test both formats on a clean device. Distinguish starting a download from verifying a readable backup.

**Confirmed:** Use no push notifications or background services for reminders. Show a non-blocking in-app reminder if saved changes remain uncovered and seven days have elapsed since the last confirmed backup, or since the first saved entry if none exists. No changes means no reminder. **Back up now** opens export. **Remind me later** postpones for one week. After export ask whether the file was saved. Starting a download is not confirmation, and confirmation is not a restore test. Show the last confirmed backup date in Settings. Sync backup status, but clear another device’s reminder only if that snapshot includes all its saved changes. For example, a laptop backup cannot clear a phone reminder for an offline edit absent from the file.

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

**Confirmed goals.** AK0, Cloudflare free tier, installable PWA, offline read/write and two-way sync. Private client-encrypted vaults; admin-issued expiring single-use invitations; unique username and master password on new devices. Never store the master password. List devices and revoke sync, without promising an offline wipe. Manual and offline unlock, optional supported biometrics, immediate hiding, configurable per-device lock after five minutes idle or one minute in background.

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

Sync independent entries while preserving conflicting versions for manual resolution. Apply the seven-day reminder and snapshot coverage rules in R8. Export JSON with a separate password requested per encrypted export or as plaintext with a warning. Restore either format as full replacement, including into a fresh vault. A new generation prevents stale uploads; offer saved unsent changes for export before discard, but delete replaced-vault drafts as specified in R7.

Confirmed scope includes online-only password changes and fresh-account recovery (R2), encrypted local drafts (R7), complete local backups (R8), and offline search, favorites, recent entries and field actions (R10).

English/Russian throughout, offline, automatic device language and manual override, localized dates and messages. User text and backup schema do not change with language. Light and Dark with System default, instant per-device switching before unlock and across all screens. Shared CSS variables, one file per theme.

**Password generator — required.** Use the supplied dialog as the reference: adjustable length (15 shown), independent switches for lowercase `a–z`, uppercase `A–Z`, digits `0–9`, special characters (examples `!@#$%`) and excluding lookalikes (`1`, `l`, `I`, `0`, `O`). All switches are on in the reference. Show the candidate, a five-segment strength meter with a localized rating, and Generate, Use and Cancel actions.

**Proposed behavior:** Use those settings as defaults. Generate offline on the device using a cryptographically secure random source from the Website login and Password editors. Include at least one character from each enabled group, apply exclusions throughout and reject impossible settings. Generate replaces the preview. Use fills the editable password field without saving the entry; Cancel leaves it untouched. Discard unused previews on lock. Do not retain a generator history. The example symbols are not an exhaustive list.

**Non-goals:** Shared items, admin reading access, public signup, email or external identity services, server recovery of a lost master password, merging restores, automatic field merging, permanent version history and remote card recognition. Browser extensions and automatic form filling are outside the initial release. Tags and custom fields remain optional ideas, not requirements.

## Alternatives Weighed

| Alternative | Disposition and trade-off |
|---|---|
| Shared household store or administrator recovery | Owner excluded: violates individual isolation. Recovery depends on a usable backup if all devices are locked. |
| Merge a restore or silently replay old edits | Owner excluded: contradicts full replacement. Export protects pending work separately. |
| Choose by time or prefer deletion | Incompatible with approved manual conflict resolution; simpler but can lose the working password. |
| Remote card recognition | Owner excluded: images must remain local, including offline. This shifts processing to the phone. |
| Existing vault instead of custom development | Reviewer comparison, not selected. Could lower maintenance; exact fit unverified. |
| Port the whole native server unchanged | Not assumed feasible. Testing a narrow AK0/host boundary first reduces commitment to an unproven runtime. |
| Require full sync or conflict resolution before export | Rejected: would prevent offline rescue. Include all locally saved versions instead. |
| Clear ordinary drafts on lock or keep them after replacement | Rejected: locking pauses editing; a successful restore replaces the vault and deletes its drafts. |
| Queue master password changes offline | Rejected: an online confirmation is required. Ordinary entry edits still work offline. |

## Key Decisions & Staging for Next Steps

**Next owner decision:** B1 covers the last saved copy when export fails or is postponed. B2 and B3 cover release trust and diagnostic privacy. B4 is a design verification obligation, not a request to revisit the agreed lock and restore rules. Round two reviewed the updated user flows, not a running implementation.

**Suggested sequence, not authorization:** (1) Define trust, diagnostics and data-loss tests. (2) Prove AK0 and Cloudflare with synthetic two-device sync, replacement and rollback. (3) Rehearse both backup formats, fresh enrollment, revocation and mixed client versions. (4) Exercise the seven forms, both languages, themes, mobile locking, optional biometrics and offline card capture. Obtain independent security review before real family data. No production service or device was exercised.

**Round-one reports:** [Design](reviews/round1/D.md) · [Zoom out](reviews/round1/Z.md) · [Readiness](reviews/round1/I.md) · [Codebase](reviews/round1/C.md) · [Comprehension](reviews/round1/U.md) · [Structure](reviews/round1/S.md). R headings use round-one IDs; B headings use round-two IDs.
