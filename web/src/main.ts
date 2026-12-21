import "./styles.css";
import clientWasmUrl from "../../generated/ak0/ClientCore/ClientCore.wasm?url";
import kdfWasmUrl from "../../generated/ak0/Kdf/ak0_wasm_kdf.wasm?url";
import type {
  vault_domain_DraftConflictStatus,
  vault_domain_DraftPayload,
  vault_domain_DraftStatusItem,
  vault_domain_EntryListItem,
  vault_domain_EntryType,
  vault_domain_IndexedBank,
  vault_domain_LockTimerPolicy,
} from "../../generated/ak0/ClientCore/ClientCore.ts";
import { CameraSafetyGuard, SingleAccountProfileGuard } from "./adapters/profile.ts";
import { tryAcquireExclusiveUnlockLock, type ExclusiveLockHandle } from "./adapters/tabLock.ts";
import {
  createEmptyPayload,
  createPasswordGeneratorDialog,
  el,
  ENTRY_TYPES,
  entryTypeLabel,
  renderBankManagerPanel,
  renderEntryDetailView,
  renderEntryEditor,
  type DetailViewHandle,
  type EntryEditorHandle,
} from "./ui/entryForms.ts";
import type { WorkerCommand, WorkerMessage } from "./worker/vaultWorker.ts";

if ("serviceWorker" in navigator) {
  navigator.serviceWorker.register("/sw.js").catch(() => undefined);
}

const rootEl = document.getElementById("app")!;
const worker = new Worker(new URL("./worker/vaultWorker.ts", import.meta.url), {
  type: "module",
});

const profileGuard = new SingleAccountProfileGuard();
const cameraGuard = new CameraSafetyGuard();
let lockHandle: ExclusiveLockHandle | null = null;
let isOnline = true;
let isUnlocked = false;
let currentMode = "Locked";
let latestBanks: readonly vault_domain_IndexedBank[] = [];
let latestDraftStatuses: readonly vault_domain_DraftStatusItem[] = [];
let latestLockPolicy: vault_domain_LockTimerPolicy = {
  idleTimeoutMs: 300_000,
  backgroundTimeoutMs: 60_000,
};
let activeDetailHandle: DetailViewHandle | null = null;
let activeEditorHandle: EntryEditorHandle | null = null;
let showingBankManager = false;
let showingSettings = false;
let pendingNewEntryType: vault_domain_EntryType | null = null;
let lastActivityPingMs = 0;

function send(cmd: WorkerCommand): void {
  worker.postMessage(cmd);
}

// B12/R7: Full-screen privacy curtain shown IMMEDIATELY on visibility hidden
const privacyCurtain = el("div", {
  className: "privacy-curtain",
  text: "Vault hidden — return to resume",
});
privacyCurtain.hidden = true;
document.body.append(privacyCurtain);

// Password Generator modal (offline CSPRNG, zero history, discarded on lock/hide)
const pwGenDialog = createPasswordGeneratorDialog({
  onGenerate: (options) => send({ type: "generate_password", options }),
  onUse: (password) => activeEditorHandle?.applyGeneratedPassword(password),
  onClearPreview: () => send({ type: "clear_password_preview" }),
});
document.body.append(pwGenDialog.dialog);

// A9 Sign-out confirmation modal
const signOutDialog = document.createElement("dialog");
signOutDialog.className = "modal-dialog";
const signOutTitle = el("h3", { text: "Sign out and remove local vault?" });
const signOutBody = el("p", { className: "banner-warn", text: "" });
const signOutActions = el("div", { className: "row" });
const signOutCancelBtn = el("button", { text: "Cancel" });
const signOutDiscardBtn = el("button", { className: "danger", text: "Sign out and discard" });
signOutCancelBtn.addEventListener("click", () => signOutDialog.close());
signOutDiscardBtn.addEventListener("click", () => {
  signOutDialog.close();
  send({ type: "sign_out", confirmDiscard: true });
  profileGuard.clearProfile();
  lockHandle?.release();
  lockHandle = null;
});
signOutActions.append(signOutCancelBtn, signOutDiscardBtn);
signOutDialog.append(signOutTitle, signOutBody, signOutActions);
document.body.append(signOutDialog);

// Header card
const header = el("section", { className: "card" });
const h1 = el("h1", { text: "PwdMngr — Slice 1B Private Vault" });
const statusLine = el("p", { className: "muted", text: "Not connected. Synthetic test data only." });
const bannerEl = el("p", { className: "banner-warn", text: "" });
header.append(h1, statusLine, bannerEl);

// Connection / Lock bar
const connectCard = el("section", { className: "card" });
const apiInput = el("input", { value: "http://127.0.0.1:8787", placeholder: "Worker API URL" });
const passInput = el("input", {
  type: "password",
  value: "SyntheticЁMaster#2026!",
  placeholder: "Synthetic test master passphrase",
});
const connectRow = el("div", { className: "row" });
const bootstrapBtn = el("button", { className: "primary", text: "Bootstrap Synthetic Account" });
const unlockBtn = el("button", { text: "Unlock" });
const lockBtn = el("button", { text: "Lock" });
const offlineToggle = el("button", { text: "Online" });
const syncBtn = el("button", { text: "Sync now" });
const banksBtn = el("button", { text: "Banks" });
const settingsBtn = el("button", { text: "Timers" });
const signOutBtn = el("button", { className: "danger", text: "Sign out" });
connectRow.append(
  bootstrapBtn,
  unlockBtn,
  lockBtn,
  offlineToggle,
  syncBtn,
  banksBtn,
  settingsBtn,
  signOutBtn,
);
connectCard.append(apiInput, passInput, connectRow);

// Main Vault Container (hidden while locked)
const vaultShell = el("div", { className: "vault-shell" });
vaultShell.hidden = true;

// Search & Filter Card
const searchCard = el("section", { className: "card" });
const searchInput = el("input", { placeholder: "Search titles, domains, usernames, banks, last 4 digits, simple notes…" });
const filterRow = el("div", { className: "row" });
const typeSelect = document.createElement("select");
const allTypesOpt = document.createElement("option");
allTypesOpt.value = "";
allTypesOpt.textContent = "All types";
typeSelect.append(allTypesOpt);
for (const t of ENTRY_TYPES) {
  const o = document.createElement("option");
  o.value = t.id;
  o.textContent = t.label;
  typeSelect.append(o);
}
const favOnlyLabel = el("label", { className: "checkbox-row" });
const favOnlyCheck = el("input", { type: "checkbox" });
favOnlyLabel.append(favOnlyCheck, el("span", { text: "Favorites only" }));

const newTypeSelect = document.createElement("select");
for (const t of ENTRY_TYPES) {
  const o = document.createElement("option");
  o.value = t.id;
  o.textContent = `+ ${t.label}`;
  newTypeSelect.append(o);
}
const newEntryBtn = el("button", { className: "primary", text: "New entry" });
filterRow.append(typeSelect, favOnlyLabel, newTypeSelect, newEntryBtn);
searchCard.append(searchInput, filterRow);

// Drafts Banner Card (surfaces A25/A26 and unfinished drafts)
const draftsCard = el("section", { className: "card" });
draftsCard.hidden = true;

// Recents Card
const recentsCard = el("section", { className: "card" });
recentsCard.hidden = true;

// Entries List Card
const listCard = el("section", { className: "card" });
const entryList = el("ul", { className: "list" });
listCard.append(el("h2", { text: "Entries" }), entryList);

// Dynamic right/detail workspace (Detail view, Editor, Bank Manager, or Timer Settings)
const workspaceSlot = el("div");

vaultShell.append(searchCard, draftsCard, recentsCard, listCard, workspaceSlot);
rootEl.append(header, connectCard, vaultShell);

function sendSearch(): void {
  send({
    type: "search",
    searchText: searchInput.value,
    typeFilter: (typeSelect.value || null) as vault_domain_EntryType | null,
    favoritesOnly: favOnlyCheck.checked,
  });
}

function clearWorkspace(): void {
  activeDetailHandle?.maskAllSecrets();
  activeDetailHandle = null;
  activeEditorHandle?.maskAllSecrets();
  activeEditorHandle = null;
  showingBankManager = false;
  showingSettings = false;
  workspaceSlot.replaceChildren();
}

function maskVisibleSecretsOnly(): void {
  activeDetailHandle?.maskAllSecrets();
  activeEditorHandle?.maskAllSecrets();
  pwGenDialog.closeAndDiscard();
  cameraGuard.stopAll();
}

// B12/R7: Immediately hide secrets & stop camera on app switch; evaluate wall-clock timeout on return!
document.addEventListener("visibilitychange", () => {
  if (document.visibilityState === "hidden") {
    maskVisibleSecretsOnly();
    if (isUnlocked) {
      privacyCurtain.hidden = false;
      send({ type: "visibility_hidden" });
    }
  } else {
    if (isUnlocked) {
      send({ type: "visibility_visible" });
    } else {
      privacyCurtain.hidden = true;
    }
  }
});

// Track genuine user interaction (throttled; never triggered by sync polling!)
function noteUserActivity(): void {
  if (!isUnlocked) return;
  const now = Date.now();
  if (now - lastActivityPingMs >= 5_000) {
    lastActivityPingMs = now;
    send({ type: "user_activity" });
  }
}
for (const evName of ["pointerdown", "keydown", "input"] as const) {
  window.addEventListener(evName, noteUserActivity, { passive: true });
}

window.addEventListener("online", () => {
  isOnline = true;
  offlineToggle.textContent = "Online";
  send({ type: "set_online", online: true });
});
window.addEventListener("offline", () => {
  isOnline = false;
  offlineToggle.textContent = "Offline";
  send({ type: "set_online", online: false });
});

searchInput.addEventListener("input", sendSearch);
typeSelect.addEventListener("change", sendSearch);
favOnlyCheck.addEventListener("change", sendSearch);

newEntryBtn.addEventListener("click", () => {
  if (currentMode !== "Unlocked") {
    bannerEl.textContent = "Edits are blocked while read-only or locked.";
    return;
  }
  pendingNewEntryType = newTypeSelect.value as vault_domain_EntryType;
  send({ type: "list_selectable_banks", currentCardBankId: null });
});

bootstrapBtn.addEventListener("click", async () => {
  bannerEl.textContent = "";
  const apiBaseUrl = apiInput.value.trim().replace(/\/+$/, "");
  const resp = await fetch(`${apiBaseUrl}/api/test/bootstrap`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ deviceLabel: "slice1b-browser" }),
  });
  if (!resp.ok) {
    bannerEl.textContent = `Bootstrap failed (${resp.status})`;
    return;
  }
  const data = (await resp.json()) as { accountId: string; deviceAuthId: string; token: string };
  // A8: Single offline account per browser profile
  const admit = profileGuard.admitAccount({
    accountId: data.accountId,
    username: "synthetic-demo",
    deviceAuthId: data.deviceAuthId,
    apiBaseUrl,
  });
  if (!admit.ok) {
    bannerEl.textContent =
      "Another account already exists in this browser profile (A8). Sign out first.";
    return;
  }
  send({
    type: "init",
    apiBaseUrl,
    accountId: data.accountId,
    deviceAuthId: data.deviceAuthId,
    bearerToken: data.token,
    clientWasmUrl,
    kdfWasmUrl,
  });
});

unlockBtn.addEventListener("click", async () => {
  bannerEl.textContent = "";
  const handle = await tryAcquireExclusiveUnlockLock();
  if (!handle.acquired) {
    // A11: Second tab stays locked; no automatic live takeover
    bannerEl.textContent =
      "Another tab or window already holds the unlocked vault. Lock or close it first.";
    return;
  }
  lockHandle = handle;
  send({ type: "unlock", password: passInput.value, memoryKib: 32768 });
});

lockBtn.addEventListener("click", () => {
  maskVisibleSecretsOnly();
  clearWorkspace();
  send({ type: "lock" });
  lockHandle?.release();
  lockHandle = null;
});

offlineToggle.addEventListener("click", () => {
  isOnline = !isOnline;
  offlineToggle.textContent = isOnline ? "Online" : "Offline";
  send({ type: "set_online", online: isOnline });
});

syncBtn.addEventListener("click", () => send({ type: "sync_now" }));

banksBtn.addEventListener("click", () => {
  if (!isUnlocked) return;
  clearWorkspace();
  showingBankManager = true;
  renderBankPanel();
});

settingsBtn.addEventListener("click", () => {
  if (!isUnlocked) return;
  clearWorkspace();
  showingSettings = true;
  renderTimerSettingsPanel();
});

signOutBtn.addEventListener("click", () => {
  send({ type: "check_sign_out" });
});

function renderBankPanel(): void {
  workspaceSlot.replaceChildren(
    renderBankManagerPanel({
      banks: latestBanks,
      readOnly: currentMode !== "Unlocked",
      onSaveBank: (bankId, name, archived) => send({ type: "save_bank", bankId, name, archived }),
      onClose: clearWorkspace,
    }),
  );
}

function renderTimerSettingsPanel(): void {
  const card = el("section", { className: "card" });
  card.append(el("h2", { text: "Auto-Lock Timeouts (B12 / R7)" }));

  const idleSelect = document.createElement("select");
  for (const [label, ms] of [
    ["1 minute", 60_000],
    ["5 minutes (default)", 300_000],
    ["15 minutes", 900_000],
    ["30 minutes", 1_800_000],
  ] as const) {
    const o = document.createElement("option");
    o.value = String(ms);
    o.textContent = label;
    idleSelect.append(o);
  }
  idleSelect.value = String(latestLockPolicy.idleTimeoutMs);

  const bgSelect = document.createElement("select");
  for (const [label, ms] of [
    ["Immediately on switch (0s)", 0],
    ["30 seconds away", 30_000],
    ["1 minute away (default)", 60_000],
    ["5 minutes away", 300_000],
  ] as const) {
    const o = document.createElement("option");
    o.value = String(ms);
    o.textContent = label;
    bgSelect.append(o);
  }
  bgSelect.value = String(latestLockPolicy.backgroundTimeoutMs);

  const row = el("div", { className: "row" });
  const saveBtn = el("button", { className: "primary", text: "Save timeouts" });
  saveBtn.addEventListener("click", () => {
    send({
      type: "set_lock_policy",
      policy: {
        idleTimeoutMs: Number(idleSelect.value),
        backgroundTimeoutMs: Number(bgSelect.value),
      },
    });
    clearWorkspace();
  });
  const closeBtn = el("button", { text: "Close" });
  closeBtn.addEventListener("click", clearWorkspace);
  row.append(saveBtn, closeBtn);

  card.append(
    el("label", { text: "Idle timeout" }),
    idleSelect,
    el("label", { text: "Background timeout" }),
    bgSelect,
    row,
  );
  workspaceSlot.replaceChildren(card);
}

function renderEntryListRows(
  container: HTMLElement,
  items: readonly vault_domain_EntryListItem[],
): void {
  container.replaceChildren();
  for (const item of items) {
    const li = el("li", { className: "row space-between entry-row" });
    const left = el("div");
    const badge =
      item.draftConflict === "Outdated"
        ? " [Draft outdated]"
        : item.draftConflict === "Deleted"
          ? " [Deleted remotely]"
          : item.hasDraft
            ? " [Draft]"
            : "";
    left.append(
      el("strong", { text: `${item.favorite ? "★ " : ""}${item.title}${badge}` }),
      el("div", {
        className: "muted",
        text: `${entryTypeLabel(item.entryType)}${item.subtitle ? ` · ${item.subtitle}` : ""}`,
      }),
    );
    const openBtn = el("button", { text: "Open" });
    openBtn.addEventListener("click", () => send({ type: "open_entry", entryId: item.entryId }));
    li.append(left, openBtn);
    container.append(li);
  }
}

function openEditor(
  draft: vault_domain_DraftPayload,
  conflict: vault_domain_DraftConflictStatus,
  selectableBanks: readonly { readonly bankId: string; readonly name: string; readonly archived: boolean; readonly selectable: boolean }[],
): void {
  clearWorkspace();
  activeEditorHandle = renderEntryEditor({
    initialDraft: draft,
    conflict,
    selectableBanks,
    onDraftChanged: (updated) => send({ type: "save_draft", draft: updated }),
    onSaveNormal: (d) =>
      send({
        type: "save_draft_entry",
        draft: d,
        intent: "NormalSave",
        acknowledgedServerVersion: null,
      }),
    onSaveAnywayOutdated: (d, currentServerVersion) =>
      send({
        type: "save_draft_entry",
        draft: d,
        intent: "ForceOverwriteOutdated",
        acknowledgedServerVersion: currentServerVersion,
      }),
    onReloadDiscardOutdated: (draftId, targetEntryId) => {
      send({ type: "discard_draft", draftId });
      send({ type: "open_entry", entryId: targetEntryId });
    },
    onSaveAsNewDeleted: (d) =>
      send({
        type: "save_draft_entry",
        draft: d,
        intent: "SaveAsNewAfterDelete",
        acknowledgedServerVersion: null,
      }),
    onDiscardCancel: (draftId) => {
      send({ type: "discard_draft", draftId });
      clearWorkspace();
    },
    onOpenPasswordGenerator: () => pwGenDialog.open(),
  });
  workspaceSlot.replaceChildren(activeEditorHandle.element);
}

worker.onmessage = (event: MessageEvent<WorkerMessage>) => {
  const msg = event.data;
  if (msg.type === "error") {
    bannerEl.textContent = `Error: ${msg.code}`;
    return;
  }

  if (msg.type === "visibility_result") {
    isUnlocked = msg.unlocked;
    if (!msg.unlocked) {
      privacyCurtain.hidden = true;
      clearWorkspace();
      lockHandle?.release();
      lockHandle = null;
    } else {
      privacyCurtain.hidden = msg.privacyHidden;
    }
    return;
  }

  if (msg.type === "password_generated") {
    pwGenDialog.showResult(msg);
    return;
  }

  if (msg.type === "sign_out_check") {
    if (!msg.check.requiresConfirmation) {
      send({ type: "sign_out", confirmDiscard: true });
      profileGuard.clearProfile();
      lockHandle?.release();
      lockHandle = null;
    } else {
      signOutBody.textContent =
        `Unsynced changes: ${msg.check.outboxCount} · Unfinished drafts: ${msg.check.draftCount}. ` +
        "Removing the local vault permanently loses work not saved elsewhere.";
      signOutDialog.showModal();
    }
    return;
  }

  if (msg.type === "selectable_banks" && pendingNewEntryType) {
    const et = pendingNewEntryType;
    pendingNewEntryType = null;
    const draft: vault_domain_DraftPayload = {
      draftId: crypto.randomUUID(),
      targetEntryId: null,
      baseServerVersion: 0,
      updatedAt: new Date().toISOString().replace(/\.\d{3}Z$/, "Z"),
      entry: createEmptyPayload(et),
    };
    openEditor(draft, { kind: "Clean" }, msg.banks);
    return;
  }

  if (msg.type === "entry_detail") {
    clearWorkspace();
    activeDetailHandle = renderEntryDetailView({
      entry: msg.entry,
      bankName: msg.bankName,
      bankArchived: msg.bankArchived,
      safeUrl: msg.safeUrl,
      hasDraft: msg.draft !== null,
      readOnly: currentMode !== "Unlocked",
      onEdit: () => {
        const draft: vault_domain_DraftPayload = msg.draft ?? {
          draftId: msg.entry.entryId,
          targetEntryId: msg.entry.entryId,
          baseServerVersion: msg.entry.changeSeq,
          updatedAt: new Date().toISOString().replace(/\.\d{3}Z$/, "Z"),
          entry: msg.entry.payload,
        };
        openEditor(draft, msg.conflict, msg.selectableBanks);
      },
      onDelete: () => {
        send({ type: "delete_entry", entryId: msg.entry.entryId });
        clearWorkspace();
      },
      onClose: clearWorkspace,
      onCopy: (text, label) => {
        navigator.clipboard?.writeText(text).catch(() => undefined);
        bannerEl.textContent = `Copied ${label}`;
      },
    });
    workspaceSlot.replaceChildren(activeDetailHandle.element);
    return;
  }

  if (msg.type === "draft_detail") {
    openEditor(msg.draft, msg.conflict, msg.selectableBanks);
    return;
  }

  if (msg.type === "save_result") {
    if (msg.ok) {
      bannerEl.textContent = "Saved locally.";
      clearWorkspace();
      return;
    }
    if (msg.decision?.kind === "RequireOutdatedConfirm" && activeEditorHandle) {
      const d = activeEditorHandle.getCurrentDraft();
      bannerEl.textContent = "This entry was changed on another device.";
      send({ type: "open_draft", draftId: d.draftId });
    } else if (msg.decision?.kind === "RequireDeletedAction" && activeEditorHandle) {
      const d = activeEditorHandle.getCurrentDraft();
      bannerEl.textContent = "This entry was deleted on another device.";
      send({ type: "open_draft", draftId: d.draftId });
    } else if (msg.decision?.kind === "Rejected") {
      bannerEl.textContent = `Save rejected: ${msg.decision.code}`;
    } else if (msg.txConflict) {
      bannerEl.textContent = `Concurrent change detected (${msg.txConflict}); please review.`;
    }
    return;
  }

  if (msg.type === "state") {
    isUnlocked = msg.unlocked;
    currentMode = msg.state.mode;
    latestLockPolicy = msg.lockPolicy;
    vaultShell.hidden = !msg.unlocked;
    if (!msg.unlocked) {
      privacyCurtain.hidden = true;
      clearWorkspace();
    }

    const kdfInfo =
      msg.kdfMs !== undefined ? ` | Argon2id: ${msg.kdfMs}ms (${msg.kdfPeakMiB} MiB)` : "";
    statusLine.textContent =
      `Mode: ${msg.state.mode} | Gen: ${msg.state.generation} | Seq: ${msg.state.lastSeq} | ` +
      `Outbox: ${msg.state.outboxCount} | Poll: ${Math.round(msg.nextPollDelayMs / 1000)}s | ` +
      `Backup covered: ${msg.backupCovered ? "yes" : "no"}${kdfInfo}`;

    if (msg.banks) {
      latestBanks = msg.banks;
      if (showingBankManager) renderBankPanel();
    }
    if (msg.draftStatuses) {
      latestDraftStatuses = msg.draftStatuses;
      draftsCard.hidden = latestDraftStatuses.length === 0;
      if (latestDraftStatuses.length > 0) {
        draftsCard.replaceChildren(el("h2", { text: `Unfinished drafts (${latestDraftStatuses.length})` }));
        const ul = el("ul", { className: "list" });
        for (const ds of latestDraftStatuses) {
          const li = el("li", { className: "row space-between" });
          const note =
            ds.conflict.kind === "Deleted"
              ? "Deleted on another device (Save as new / Discard)"
              : ds.conflict.kind === "Outdated"
                ? "Changed on another device (Review before saving)"
                : ds.targetEntryId
                  ? "Unfinished edit"
                  : "New unsaved entry";
          li.append(el("span", { text: note }));
          const resumeBtn = el("button", { text: "Open draft" });
          resumeBtn.addEventListener("click", () => send({ type: "open_draft", draftId: ds.draftId }));
          li.append(resumeBtn);
          ul.append(li);
        }
        draftsCard.append(ul);
      }
    }
    if (msg.recents) {
      recentsCard.hidden = msg.recents.length === 0;
      if (msg.recents.length > 0) {
        const ul = el("ul", { className: "list" });
        renderEntryListRows(ul, msg.recents);
        recentsCard.replaceChildren(el("h2", { text: "Recent" }), ul);
      }
    }
    if (msg.items) {
      renderEntryListRows(entryList, msg.items);
    }
  }
};
