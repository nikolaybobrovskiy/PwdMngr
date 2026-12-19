## Design-Brainstormer — PwdMngr

**D1 — Blocker | Architecture: atomic vault replacement** (`feature_concept.md:23–25`)  
**Risk:** An interrupted restore can leave a partial vault, and a delayed write can bring back data the restore replaced.  
**Required safeguard:** Validate and stage the full replacement before atomically activating it. Check the generation when each write commits, not just when sync starts. Reject writes from old generations and retain the device’s pending changes until the user can export or explicitly discard them.

**D2 — Blocker | Architecture: vault trust boundary** (`feature_concept.md:5–8,24`)  
**Risk:** Client-side encryption alone does not explain what the service learns during sign-in, which credentials device revocation invalidates, or why the code served to the PWA is trusted with plaintext.  
**Required safeguard:** Specify sign-in, vault unlock, device authorization, and backup recovery separately. Require established cryptographic libraries, name the hosted-client trust assumption, and verify that revocation stops sync without claiming to erase offline copies.

**D3 — Major | Architecture and storage: conflict retention** (`feature_concept.md:22–23`)  
**Risk:** CalCalc’s last-change-wins and delete-wins rules would discard changes PwdMngr promises to preserve. Keeping every conflict, deletion marker, and retry record forever would instead make storage grow without bound. (`CalCalc/docs/designs/calcalc.md:436–456`)  
**Required safeguard:** Reuse the outbox and retry patterns, not the conflict policy. Specify what counts as a concurrent edit, retain unresolved versions without blocking unrelated entries, and define when sync metadata can be pruned and when a long-offline device must refresh.

**D4 — Major | Cost and quota economics: reconnect and restore bursts** (`feature_concept.md:3,22–25`)  
**Risk:** Family size does not bound peak requests or database work. Reconnecting devices, retries, and a large restore can overlap. If D1 is selected, hitting an account-wide daily row limit stops queries until reset. ([developers.cloudflare.com](https://developers.cloudflare.com/workers/platform/limits/?ref=arabroot.io&utm_source=openai))  
**Required safeguard:** Budget peak requests, database rows read and written, CPU time, and stored bytes for that combined case. Cap and paginate batches, back off on quota errors, and keep offline edits durably queued without reporting them as synced.

**D5 — Major | Architecture: AK0 deployment boundary** (`feature_concept.md:3`)  
**Risk:** CalCalc demonstrates a native AK0/SQLite server and a browser WASM core. FrangipaniMenu demonstrates Pages with D1/R2 bindings. Neither demonstrates that CalCalc’s native host runs on Cloudflare. (`CalCalc/README.md:3–8`; `FrangipaniMenu/wrangler.jsonc:2–25`) ([developers.cloudflare.com](https://developers.cloudflare.com/workers/runtime-apis/webassembly/?ref=blog.cloudflare.com&utm_source=openai))  
**Required safeguard:** Pin the AK0 compiler/runtime and name what runs in AK0 versus the browser and Cloudflare host. Require a small deployed proof of an AK0-backed sync operation and an atomic generation switch before committing to that topology.

**D6 — Major | Browser resources: offline durability and locking** (`feature_concept.md:7–8,22–25`)  
**Risk:** Browser storage eviction can erase the only copy of unsynced edits, and a frozen PWA cannot rely on its background timer firing before the vault is shown again. ([developer.mozilla.org](https://developer.mozilla.org/en-US/docs/Web/API/Storage_API/Storage_quotas_and_eviction_criteria?utm_source=openai))  
**Required safeguard:** Define supported browser/device combinations, request persistent storage where available, and distinguish local-only changes from synced ones. On resume, check the lock deadline before showing plaintext and test app-switcher previews on supported devices.

**D7 — Major | Client resource economics: offline card OCR** (`feature_concept.md:19–20`)  
**Risk:** Both script models must be available offline; camera input and model assets compete for memory and storage on phones. A successful desktop demo would not establish mobile readiness. ([tesseract-ocr.github.io](https://tesseract-ocr.github.io/tessdoc/Data-Files.html?utm_source=openai))  
**Required safeguard:** Set download, decoded-image, peak-memory, and latency budgets on the weakest supported phone. Verify both scripts in airplane mode, keep images out of persistent storage and telemetry, and preserve manual entry if OCR assets are unavailable. Keep server OCR and LLM spend at zero.

No files modified.
