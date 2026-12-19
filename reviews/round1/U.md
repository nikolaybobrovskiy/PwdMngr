**Scope:** `feature_concept.md`, Mode: BRAINSTORM. No `AGENTS.md` was found in the project directory or its parent directories. The EGM repository’s `AGENTS.md` contains contribution and PR guidance, which does not change this read-only review.

**U1 — Major**
- **Dimension:** UX & Developer Ergonomics
- **Usability Friction:** “Family vault” may imply shared household entries, but each member’s vault is isolated and cannot be shared.
- **Ergonomic Requirement:** Describe it as a family account with separate private vaults, and make the privacy boundary clear during invitations and onboarding.

**U2 — Major**
- **Dimension:** UX & Developer Ergonomics
- **Usability Friction:** The concept defines what entries contain, but not how users find and use credentials in other apps. Individual field copying is only an unapproved proposal.
- **Ergonomic Requirement:** Define the minimum retrieval flow for each entry type, including how users expose or transfer the needed fields.

**U3 — Major**
- **Dimension:** UX & Developer Ergonomics
- **Usability Friction:** Search is defined for notes but not for logins, cards, passwords, or passports; general search is explicitly unapproved.
- **Ergonomic Requirement:** Define how users locate non-note entries, or state the intended browsing method and its limits.

**U4 — Major**
- **Dimension:** UX & Developer Ergonomics
- **Usability Friction:** “Secure note” and “Simple note” have different preview, reveal, and search behavior, but the labels alone may not help users choose the safer type for sensitive content.
- **Ergonomic Requirement:** Explain the visibility and search differences at note creation and when switching note types.

**U5 — Major**
- **Dimension:** UX & Developer Ergonomics
- **Usability Friction:** Invitations are single-use and expiring, but with no email or public registration, the invitation handoff and acceptance flow are unspecified.
- **Ergonomic Requirement:** Define what the invitee receives, how they use it, and what they should do if it is expired or already used.

**U6 — Major**
- **Dimension:** UX & Developer Ergonomics
- **Usability Friction:** “Vault generation” and “previous generation” are implementation-oriented terms for a destructive replacement flow. The concept says to warn and offer export, but does not specify how users understand which changes or devices are affected.
- **Ergonomic Requirement:** Before replacement, explain in plain language what will be replaced and what unsynced changes are at risk; define the device’s accept-or-decline path.

**U7 — Major**
- **Dimension:** UX & Developer Ergonomics
- **Usability Friction:** App switching hides contents immediately, and background locking can follow. The concept does not say what happens to an unsaved entry or capture in progress.
- **Ergonomic Requirement:** Define and communicate what happens to unfinished work when the app is hidden or locks.

**U8 — Nit**
- **Dimension:** UX & Developer Ergonomics
- **Usability Friction:** “Code” does not indicate what users should store there or whether it has behavior distinct from a generic text field.
- **Ergonomic Requirement:** Clarify the intended use in the entry label or creation prompt.

**U9 — Nit**
- **Dimension:** UX & Developer Ergonomics
- **Usability Friction:** Weekly reminders are specified when data changed that week, but the concept does not say whether a completed backup suppresses a reminder.
- **Ergonomic Requirement:** Define when reminders stop, repeat, or can be dismissed.
