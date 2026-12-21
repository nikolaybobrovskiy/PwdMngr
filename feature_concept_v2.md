# PwdMngr — round two concept, 2026-12-19

Build a simple private family vault as an installable offline-first PWA for phones and computers. Implement in AK0 (AgentKernelLab). Use CalCalc as the offline sync reference and FrangipaniMenu as the Cloudflare free-tier production hosting reference. The boundaries between AK0 and platform integrations are open. This is a concept, not a tested implementation.

## Accounts and access
Each user has a fully isolated client-encrypted vault. No sharing, delegation or administrator access to vault contents. The service stores encrypted vault contents only. Administrator issues expiring single-use invitations. Each member chooses a unique username and master password. No public registration, email service, external identity provider or server password recovery.
On a new device use username and master password to download the encrypted vault and enable offline use. Never store the master password on device or server. Users list their own devices and revoke sync access. Revocation does not erase offline copies.
Allow offline unlock and optional biometric unlock where supported. Hide contents immediately when switching apps. Manual lock plus per-device configurable automatic lock defaults: five minutes idle or one minute in background.

## Entry types
- Website login: title, URL, username, email, password, notes.
- Payment card: title, bank from the user's maintained list, cardholder, card number, expiration, CVV, PIN, notes. Sync and back up the bank list with the vault.
- Password: title, optional username, password, notes.
- Secure note: title, multiline text. Show title only in lists, search title only, require Reveal for content.
- Code: title, code, notes.
- Passport: title, number, type, issuing country, issuing authority, issuing authority code, issue date, expiration date, place of birth.
- Simple note: title, multiline text. Show preview, display immediately when opened and search title and body. Both kinds of note require an unlocked vault and encrypted storage and sync.

## Card capture
Allow manual entry or camera and existing photos, either side. Read Latin and Cyrillic locally and offline. Never upload or retain card images in the application. Suggest number, cardholder, expiration and bank matched to the user's list. Accept partial results, leave uncertain fields empty, allow corrections and require explicit save. CVV and PIN are manual only.

## Offline changes and replacement
Read and edit offline, sync in both directions on reconnection. Automatically sync independent items. Preserve both concurrent edits to the same entry for manual resolution. Preserve edits against concurrent deletion until resolved. Unrelated entries continue syncing. No automatic field merging or permanent version history.
Export all user vault data to simple JSON, either encrypted with a separate password requested for that export or plaintext with an explicit warning. User safeguards the file. Losing the master password with no unlocked device means the original vault cannot be recovered; a usable backup can populate a fresh vault with a new master password.
Restore either format as full replacement, not a merge. Create a new vault generation. Devices joining after replacement must accept it and never upload saved but unsent changes from the previous generation. Warn and offer local export before discarding those changes.

## Presentation
English and Russian throughout, including offline screens, errors, dialogs, dates and reminders. Default to device language with manual override. Do not translate user data or tie backup format to display language.
Light and Dark themes with System default following device appearance. Instant per-device switching, offline and before unlock, consistent across all screens. Use shared CSS variables and a single file per theme so additional themes need no component changes.

## Master password and account recovery
**Confirmed:** Change the master password online only. After confirmation the initiating device continues working. Other devices may still unlock an offline copy with the old password until reconnecting; require sign-in with the new password before sync and retain pending edits. Existing backups keep their independent passwords.
After complete lockout, the administrator issues a new invitation. The member creates a separate account and master password and imports the backup, supplying its own password if encrypted. The old account remains untouched unless the administrator explicitly disables or deletes it. Neither action grants access to its contents.

## Drafts
**Confirmed:** Automatically keep unfinished ordinary edits as encrypted local drafts. Hide immediately, resume after unlock, and delete on Save or Cancel. Never sync or export drafts. Discard temporary card images and unconfirmed recognition results on lock or cancellation. On confirmed replacement, delete all drafts for that vault on each device when it learns of the restore, without export or recovery. A failed or uncertain restore does not clear drafts. Saved but unsent entries are not drafts.

## Backup contents and reminders
**Confirmed:** Both formats capture the complete saved local vault, including banks, unsent edits and all unresolved versions with deletion choices. Preserve conflicts as unresolved data, not upload requests. Exclude drafts, account credentials, sessions, invitations, device permissions and sync queues. Warn when the snapshot may lack changes from other devices.
**Confirmed:** Use no push notifications or background services for reminders. Show a non-blocking in-app reminder if saved changes remain uncovered and seven days have elapsed since the last confirmed backup, or since the first saved entry if none exists. No changes means no reminder. **Back up now** opens export. **Remind me later** postpones for one week. After export ask whether the file was saved. Starting a download is not confirmation, and confirmation is not a restore test. Show the last confirmed backup date in Settings. Sync backup status, but clear another device’s reminder only if that snapshot includes all its saved changes. For example, a laptop backup cannot clear a phone reminder for an offline edit absent from the file.

## Retrieval and field actions
**Confirmed:** Put live search at the top. Filter by type, list favorites first with alphabetical ordering, and show recent entries separately. Search locally after unlock, offline and case-insensitively in English and Russian. Match titles, usernames, email addresses, website domains, bank names, simple-note text and the last four digits of payment cards. Never match passwords, PINs, CVVs, stored code values or secure-note bodies. Provide separate Copy and Reveal actions per relevant field. Copy passwords without revealing them, open website URLs directly and hide sensitive values again on leaving the entry.

## Password generation
**Password generator — required.** Use the supplied dialog as the reference: adjustable length (15 shown), independent switches for lowercase `a–z`, uppercase `A–Z`, digits `0–9`, special characters (examples `!@#$%`) and excluding lookalikes (`1`, `l`, `I`, `0`, `O`). All switches are on in the reference. Show the candidate, a five-segment strength meter with a localized rating, and Generate, Use and Cancel actions.

## Scope exclusions
**Non-goals:** Shared items, admin reading access, public signup, email or external identity services, server recovery of a lost master password, merging restores, automatic field merging, permanent version history and remote card recognition. Browser extensions and automatic form filling are outside the initial release. Tags and custom fields remain optional ideas, not requirements.

## Open proposals, not requirements
**Proposed behavior:** Use those settings as defaults. Generate offline on the device using a cryptographically secure random source from the Website login and Password editors. Include at least one character from each enabled group, apply exclusions throughout and reject impossible settings. Generate replaces the preview. Use fills the editable password field without saving the entry; Cancel leaves it untouched. Discard unused previews on lock. Do not retain a generator history. The example symbols are not an exhaustive list.
Remembering generator settings per device, encrypted export by default, versioned backups, validation and a confirmation with date and item count before replacement are proposals.
