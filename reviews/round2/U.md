## Comprehension-Brainstormer report

Reviewed only `feature_concept_v2.md` (lines 1–53); no prior reviews used. All findings are in the **UX & Developer Ergonomics** dimension.

- **U1 — Major** — **Lines 23, 39.** Conflict handling preserves competing edits, including edits against deletion, but leaves the user’s resolution task undefined.  
  **Product decision:** Specify what users must review and choose, and that unresolved content is retained until they explicitly resolve it.  
  **Later design check:** Validate the comparison and resolution interface.

- **U2 — Major** — **Lines 24–25, 39–40, 53.** Restore replaces the vault, while accepting a new generation can discard unsent changes. The concept proposes a confirmation, but does not commit to what users must see before accepting.  
  **Product decision:** Require a clear pre-replacement explanation of affected local changes, export options, and consequences.  
  **Later design check:** Decide the confirmation layout and whether to show counts or dates.

- **U3 — Major** — **Lines 6–8, 32–33.** Device unlock, sync authorization, password changes, and recovery through a separate account are distinct states; users could mistake offline access for continued sync access or recovery of the old account.  
  **Product decision:** Make clear what remains accessible on each device, what requires the new password, and that recovery uses a backup rather than restoring the old account.  
  **Later design check:** Test the prompts and transitions for password changes, reconnecting, and lockout recovery.

- **U4 — Nit** — **Lines 14, 17, 43.** Secure and simple notes have similar fields but different preview and search behavior, which may make the creation choice hard to judge.  
  **Product decision:** Explain the privacy and search differences when users choose a note type.  
  **Later design check:** Verify localized labels and that secure-note bodies never appear in previews or search results.

- **U5 — Major** — **Lines 20, 23, 25, 28, 32, 36.** Errors must be translated, but the concept does not require critical failures to explain whether data was saved, whether retrying is safe, or what to do next. This matters for OCR, sync, and restore.  
  **Product decision:** Require actionable failure feedback that states the data status and next safe action.  
  **Later design check:** Write and test localized messages for each failure state.

No `AGENTS.md` was found in the project directory or its parent directories. I inspected `I:/progs/egm/AGENTS.md`; its PR-specific rules do not apply to this read-only concept review. No files were modified.
