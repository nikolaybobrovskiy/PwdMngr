## Zoom-out brainstorm — PwdMngr

**Do not turn the whole concept into a first-release commitment.** Establish why the family needs a new vault, and settle what happens to saved offline work after a restore. The other risks can be staged without dropping confirmed requirements.

**Dimension for all findings:** Contrarian / YAGNI & Code Minimization. Line references are to `feature_concept_v2.md` unless otherwise named.

### Product decisions

- **Z1 — Major | Build versus adopt (L3–8, L49).** The concept says what to build, but not which family workflow an existing password manager fails. With sharing and autofill out of scope, compare an existing offline-capable manager against the actual must-haves: isolated vaults, offline edits, and recovery from a user-held backup. If AK0 is itself a project goal, say so separately; it changes the build-versus-adopt decision.
- **Z2 — Blocker | Saved work after replacement (L23–25, L32, L36, L39).** After a restore, an offline device may hold the only copy of a saved edit. The concept forbids uploading it and offers an export, but does not say whether that export remains available if the user dismisses it or must first sign in again. Require an explicit discard decision for saved unsent work. Keep it separate from drafts, whose deletion is already confirmed. This is a decision about data loss, not a request for merge restore or version history.
- **Z3 — Major | Backup reminders depend on what the file contains (L39–40).** The last confirmed backup date cannot tell whether a laptop export covered a phone’s offline edit. Keep the date separate from the reminder-clearing rule. If reliable cross-device coverage is too much for the first release, seek approval to keep reminders device-local; that may produce extra reminders, but avoids falsely clearing one.
- **Z4 — Major | Card recognition need not gate the vault (L12, L19–20, L36).** Manual entry already completes the card workflow. Two-sided offline recognition in Latin and Cyrillic adds a separate quality and image-handling burden. Stage it after manual entry and validate it with representative cards before committing it to a release. Keep CVV and PIN manual.
- **Z5 — Nit | Keep presentation requirements, not speculative machinery (L28–29, L45–46, L51–53).** Keep English/Russian, Light/Dark/System, and the required generator. Leave theme file layout to design, defer remembered generator settings, and prefer an established strength estimator over writing one to match the five-segment display.

### Later design checks

- **Z6 — Major | Reuse CalCalc’s sync pattern, not its vault semantics (L3, L22–25, L39).** CalCalc has a local IndexedDB store, outbox, and pull/push loop (`CalCalc/web/src/data/db.ts:1–7`, `sync.ts:1–9`). Its sync code imports food-specific types (`sync.ts:12–27`). Reuse the storage and scheduling patterns where they fit; check ordinary conflicts and rejection of writes from a replaced vault separately. No PwdMngr implementation source surfaced in the repository inventory.
- **Z7 — Major | Prove the AK0/platform split before generalizing it (L3, L6–8, L32).** AK0 has a CalCalc paging example (`AgentKernelLab/examples/ak0_03/calcalc/sync_page.ak0:4,23–28`), and FrangipaniMenu has a Pages/D1 deployment reference (`FrangipaniMenu/wrangler.jsonc:13–15`). Neither establishes vault runtime fit or free-tier viability. Validate one thin path—sign in, save offline, reconnect, restore—on the intended phone and desktop targets. Keep biometrics conditional and use established security libraries rather than expanding AK0 to implement platform services.

No files modified. Reuse findings are based on source inspection, not runtime tests.
