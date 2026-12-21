# Stage 5 — Initial Zoom Out Review

**Verdict: Revise the architecture before expanding implementation.** The objective is clear: each family member needs a private vault that remains useful offline, syncs when possible, and can be restored without old uploads undoing the replacement. The draft specifies many individual decisions, but it does not yet show the smallest end-to-end design that satisfies them.

1. **Blocker — Native AK0 async is a prerequisite without a demonstrated need.** `design_draft.md:65–81, 194–200, 226–230`

   A3 commits to new compiler and runtime support largely to make workflows read sequentially. The app still has to recover from committed state after restart, so native suspension does not remove that work. The pinned checkout already has a WASM export path and TypeScript binding generation (`AgentKernelLab/ak0.py:300`, `ak_wasm_v2.py:343–344`), but that is not proof of the proposed async runtime on either host. Keep AK0 in charge of business decisions and compare native async with a thin host adapter that returns operation results to AK0. Use the same synthetic offline-save, reconnect, and interrupted-restore flow for both. Make native async a dependency only if the simpler boundary cannot meet a named requirement.

2. **Major — The routine sync path is described as triggers and rules, not as one data flow.** `design_draft.md:83–95, 110–116, 130–136, 194–200, 232–238`

   A4 limits what a changed entry uploads, A5 decides which write wins, and A24 decides when to check. The draft does not say how a returning device learns what changed since its last successful check or when it can safely record that progress. That makes it hard to judge whether each poll transfers a small delta or revisits much of the vault, which matters to the free-tier constraint. Show one save through local commit, server acceptance or rejection, incremental download on a second device, and a generation change that requires a fresh download. Reuse CalCalc’s account-scoped IndexedDB and atomic record-plus-outbox pattern (`CalCalc/web/src/data/db.ts:146–178, 207–227`), not its app-specific schema or sync engine by default.

3. **Major — The draft specifies several authority checks without showing the boundary between them.** `design_draft.md:32–43, 130–136, 152–170, 196–216, 322–328, 350–362`

   A device can be locally unlocked, authorized to sync, or allowed to receive a status notice after its sync authorization is invalidated. Those are different permissions, but the draft explains them one operation at a time. Show how a new installation signs in and obtains the protected vault key, how subsequent offline unlock differs from sign-in, and what a status-only check can establish. Put the resulting actions—preserve, lock, require online sign-in, or wipe—in one table. This preserves the distinct policies without making every workflow interpret account and device state on its own.

4. **Major — Restore and password change duplicate outcome handling without defining a common rule for how long outcomes remain knowable.** `design_draft.md:144–150, 178–224, 324–326, 350–362`

   Both flows must recover the original result, and neither treats a missing reply or record as proof of failure. Restore also records cancellation even when the first request never arrived. If outcome records are removed too early, a returning device may remain restricted with no safe way to proceed; if every record stays forever, the free-tier estimate must include them. Define one small outcome contract covering committed, definitively not committed, and still unknown, including what happens after cleanup. Keep the product behaviors separate: uncertain restore permits read-only access; uncertain password change locks the installation. This does not require a general workflow engine.

5. **Major — Cross-device backup reminders hide a second tracking problem.** `design_draft.md:48–50, 194–200, 226–230`; `concepts_brief.md:41–45, 195–201`

   A backup can contain local-only saves, and another device’s reminder clears only if that *one* snapshot covers all the relevant saves. The draft budgets for coverage metadata without saying what must be kept or how coverage is established. Describe the minimum evidence using this case: a laptop exports while a phone has an unsynced edit, then the phone reconnects before the laptop confirms the file was saved. The phone must still show its reminder. Keep unknown coverage conservative and avoid introducing a second edit history just for reminders.

6. **Major — Automatic window takeover adds coordination that exclusivity alone does not require.** `design_draft.md:118–128, 138–142`

   A11 requires a successful unlock to transfer control while preserving the previous window’s in-progress edit, stopping sync, and preventing a suspended window from acting when it returns. One unlocked window is a clear constraint; automatic takeover is an additional convenience with its own failure cases. Compare it with keeping the second window locked and asking the user to lock or close the first. Keep automatic takeover only if that simpler behavior fails a concrete workflow.

7. **Major — The product scope is clear, but the feasibility work is not ordered around the riskiest assumptions.** `design_draft.md:24–35, 97–108, 194–200, 226–230, 364–366`

   The first release combines a new AK0 runtime path, a free-tier hosting constraint, multiple installed-browser environments, and offline card recognition in two scripts. The draft lists tests but does not say which result should stop or redirect the work. Start with fictional records and a two-device save, reconnect, and replacement on the intended host and an installed phone. Measure that path before building out the forms. Prove manual card entry independently, then test bundled recognition on the weakest supported phone. These are sequencing changes, not cuts to the approved release.

8. **Nit — The architecture decisions mix durable constraints with implementation mechanics and test scripts.** `design_draft.md:89–95, 110–116, 186–200, 298–320, 338–348`

   Keep decisions such as deletion winning, saves being atomic, and invitations expiring in the architecture. Move column spelling, zero-row handling, exact boundary fixtures, and repeated race-test lists to a later implementation or acceptance section. Give related decisions one place to explain their shared rule so the rule is not restated differently across sections.

**Read coverage:** Read `design_draft.md` lines 1–366, `zoom_out.md` lines 1–74, `zoom-out-standard.md` lines 1–60, `concepts_brief.md` lines 1–274, and `SPEC-0.21.md` lines 1–50 in full. The AK0 spec matched the pinned revision. For the two projects named at line 12, read CalCalc’s `README.md` and FrangipaniMenu’s `wrangler.jsonc` in full and searched reference source for reuse; those repositories were not read in full. PwdMngr’s inventory contained no application source, `AGENTS.md`, `README.md`, or `context.md`; no CloudOffice.Agents rulebook was referenced by the target or located through project instructions. Indirect links to archived reviews were not followed. No direct file read was incomplete, no runtime tests were run, and no files were created or modified.
