# PwdMngr — scope approved for brainstorming, 2026-12-19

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
Export all user vault data to simple JSON, either encrypted with a separate password requested for that export or plaintext with an explicit warning. User safeguards the file. Remind once a week if data changed that week. Losing the master password with no unlocked device means the original vault cannot be recovered; a usable backup can populate a fresh vault with a new master password.
Restore either format as full replacement, not a merge. Create a new vault generation. Devices joining after replacement must accept it and never upload pending changes from the previous generation. Warn and offer local export before discarding those changes.

## Presentation
English and Russian throughout, including offline screens, errors, dialogs, dates and reminders. Default to device language with manual override. Do not translate user data or tie backup format to display language.
Light and Dark themes with System default following device appearance. Instant per-device switching, offline and before unlock, consistent across all screens. Use shared CSS variables and a single file per theme so additional themes need no component changes.

## Open proposals, not approved requirements
Favorites, tags, custom fields, general search beyond the note rules and individual field copying were suggested. Encrypted export by default, a versioned backup, full validation and confirmation showing date and count before replacement, and suppressing reminders after a current backup were proposed. Exact account re-enrollment and implementation details remain open.
