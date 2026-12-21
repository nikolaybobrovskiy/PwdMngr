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
import { decodeImageSourceToTransientRgba } from "./adapters/cardOcr.ts";
import {
  WebAuthnPrfDeviceAuthProvider,
  type DeviceAuthEnvironmentProbe,
} from "./adapters/deviceAuth.ts";
import { DEFAULT_BACKUP_META, type BackupReminderMeta } from "./adapters/idb.ts";
import { CameraSafetyGuard, SingleAccountProfileGuard } from "./adapters/profile.ts";
import { tryAcquireExclusiveUnlockLock, type ExclusiveLockHandle } from "./adapters/tabLock.ts";
import { ThemeController, type ThemePreference } from "./adapters/theme.ts";
import { I18nController, type LocalePreference } from "./i18n/messages.ts";
import {
  renderBackupRestorePanel,
  renderDiagnosticsPanel,
  type BackupPanelHandle,
} from "./ui/backupPanels.ts";
import {
  createEmptyPayload,
  createPasswordGeneratorDialog,
  el,
  ENTRY_TYPES,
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

// Per-device offline localization & single-file CSS theme switching (active BEFORE unlock!)
const i18n = new I18nController();
const themeCtrl = new ThemeController();
if (typeof window !== "undefined" && typeof window.matchMedia === "function") {
  window.matchMedia("(prefers-color-scheme: dark)").addEventListener("change", () => {
    themeCtrl.apply();
  });
}

const profileGuard = new SingleAccountProfileGuard();
const cameraGuard = new CameraSafetyGuard();
const deviceAuthProvider = new WebAuthnPrfDeviceAuthProvider();
let deviceAuthProbe: DeviceAuthEnvironmentProbe = {
  supported: false,
  verified: false,
  prfSupported: false,
  platform: "unknown",
  reason: "probing",
};
let deviceAuthEnrolled = false;
let currentSessionEpoch = 0;
let activeDeviceAuthAbort: AbortController | null = null;
let pendingDeviceAuthExportArgs:
  | { readonly mode: "encrypted"; readonly filePassword: string; readonly confirmFilePassword: string }
  | { readonly mode: "plaintext"; readonly plaintextWarningAccepted: boolean }
  | null = null;
let lockHandle: ExclusiveLockHandle | null = null;
let authInFlight = false;
let allowTestBootstrap = false;
let passInputTouchedByUser = false;
let onlineAuthTouchedByUser = false;
let workerInitialized = false;
let initializingProfile = false;
let isOnline = typeof navigator !== "undefined" ? navigator.onLine : true;
let isUnlocked = false;
let currentMode = "SignedOut";

function releaseTabLock(): void {
  lockHandle?.release();
  lockHandle = null;
}

async function acquireTabLockForAction(): Promise<boolean> {
  if (lockHandle?.acquired) return true;
  const handle = await tryAcquireExclusiveUnlockLock();
  if (!handle.acquired) {
    bannerEl.textContent = i18n.t("tabLockBlocked");
    return false;
  }
  lockHandle = handle;
  return true;
}
let latestBanks: readonly vault_domain_IndexedBank[] = [];
let latestDraftStatuses: readonly vault_domain_DraftStatusItem[] = [];
let latestBackupMeta: BackupReminderMeta = { ...DEFAULT_BACKUP_META };
let hasPendingExportConfirm = false;
let latestLockPolicy: vault_domain_LockTimerPolicy = {
  idleTimeoutMs: 300_000,
  backgroundTimeoutMs: 60_000,
};
let activeDetailHandle: DetailViewHandle | null = null;
let activeEditorHandle: EntryEditorHandle | null = null;
let activeBackupHandle: BackupPanelHandle | null = null;
let showingBankManager = false;
let showingSettings = false;
let showingDeviceAuthPanel = false;
let pendingNewEntryType: vault_domain_EntryType | null = null;
let lastActivityPingMs = 0;

function send(cmd: WorkerCommand, transfer?: Transferable[]): void {
  if (transfer && transfer.length > 0) {
    worker.postMessage(cmd, transfer);
  } else {
    worker.postMessage(cmd);
  }
}

// B12/R7: Full-screen privacy curtain shown IMMEDIATELY on visibility hidden
const privacyCurtain = el("div", {
  className: "privacy-curtain",
  text: i18n.t("privacyCurtain"),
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
const signOutTitle = el("h3", { text: i18n.t("signOutTitle") });
const signOutBody = el("p", { className: "banner-warn", text: "" });
const signOutActions = el("div", { className: "row" });
const signOutCancelBtn = el("button", { text: i18n.t("cancelBtn") });
const signOutDiscardBtn = el("button", { className: "danger", text: i18n.t("signOutDiscardBtn") });
signOutCancelBtn.addEventListener("click", () => signOutDialog.close());
signOutDiscardBtn.addEventListener("click", () => {
  signOutDialog.close();
  authInFlight = false;
  send({ type: "sign_out", confirmDiscard: true });
  profileGuard.clearProfile();
  releaseTabLock();
});
signOutActions.append(signOutCancelBtn, signOutDiscardBtn);
signOutDialog.append(signOutTitle, signOutBody, signOutActions);
document.body.append(signOutDialog);

// Header card with instant offline EN/RU & Light/Dark/System selectors (available BEFORE unlock!)
const header = el("section", { className: "card" });
const headerTop = el("div", { className: "row space-between" });
const h1 = el("h1", { text: i18n.t("appTitle") });

const prefBar = el("div", { className: "row pref-bar" });
const langField = el("label", { className: "pref-field" });
const langLabelSpan = el("span", { className: "muted", text: i18n.t("languageLabel") });
const langSelect = document.createElement("select");
langSelect.ariaLabel = i18n.t("languageLabel");
langField.append(langLabelSpan, langSelect);

const themeField = el("label", { className: "pref-field" });
const themeLabelSpan = el("span", { className: "muted", text: i18n.t("themeLabel") });
const themeSelect = document.createElement("select");
themeSelect.ariaLabel = i18n.t("themeLabel");
themeField.append(themeLabelSpan, themeSelect);

prefBar.append(langField, themeField);
headerTop.append(h1, prefBar);

const statusLine = el("p", { className: "muted", text: i18n.t("notConnected") });
const bannerEl = el("p", { className: "banner-warn", text: "" });
header.append(headerTop, statusLine, bannerEl);

// Connection / Lock bar
const connectCard = el("section", { className: "card" });
const apiBaseUrl = (
  typeof window !== "undefined" &&
  window.location.origin.startsWith("http") &&
  window.location.port !== "5173"
    ? window.location.origin
    : "http://127.0.0.1:8787"
).replace(/\/+$/, "");
const passInput = el("input", {
  type: "password",
  value: "",
  placeholder: i18n.t("masterPassPlaceholder"),
});
const connectRow = el("div", { className: "row" });
const bootstrapBtn = el("button", { className: "primary", text: i18n.t("bootstrapBtn") });
const unlockBtn = el("button", { text: i18n.t("unlockBtn") });
const unlockDeviceAuthBtn = el("button", { text: i18n.t("unlockDeviceAuthBtn") });
unlockDeviceAuthBtn.hidden = true;
const lockBtn = el("button", { text: i18n.t("lockBtn") });
const offlineToggle = el("button", { text: i18n.t("online") });
const syncBtn = el("button", { text: i18n.t("syncNow") });
const banksBtn = el("button", { text: i18n.t("banksBtn") });
const backupBtn = el("button", { text: i18n.t("backupBtn") });
const deviceAuthBtn = el("button", { text: i18n.t("deviceAuthBtn") });
const settingsBtn = el("button", { text: i18n.t("timersBtn") });
const diagBtn = el("button", { text: i18n.t("diagnosticsBtn") });
const signOutBtn = el("button", { className: "danger", text: i18n.t("signOutBtn") });
connectRow.append(
  bootstrapBtn,
  unlockBtn,
  unlockDeviceAuthBtn,
  lockBtn,
  offlineToggle,
  syncBtn,
  banksBtn,
  backupBtn,
  deviceAuthBtn,
  settingsBtn,
  diagBtn,
  signOutBtn,
);
connectCard.append(passInput, connectRow);

// Multi-device Online Sign-In & Invite Registration panel (open by default in production; collapsed on staging when test bootstrap is active)
const onlineAuthDetails = document.createElement("details");
onlineAuthDetails.open = true;
const onlineAuthSummary = el("summary", {
  className: "muted",
  text: i18n.t("onlineAuthSummary"),
});
const onlineAuthForm = el("div", { className: "row" });
const authUserInput = el("input", { placeholder: i18n.t("usernamePlaceholder") });
const authInviteInput = el("input", { placeholder: i18n.t("inviteTokenPlaceholder") });
const onlineSignInBtn = el("button", { text: i18n.t("onlineSignInBtn") });
const registerInviteBtn = el("button", { text: i18n.t("registerInviteBtn") });
onlineAuthForm.append(authUserInput, authInviteInput, onlineSignInBtn, registerInviteBtn);
onlineAuthDetails.append(onlineAuthSummary, onlineAuthForm);
connectCard.append(onlineAuthDetails);

onlineSignInBtn.addEventListener("click", async () => {
  if (authInFlight) return;
  bannerEl.textContent = "";
  const username = authUserInput.value.trim();
  if (!username || !passInput.value) {
    bannerEl.textContent = i18n.t("err_invalid_login_body");
    return;
  }
  const existing = profileGuard.getActiveProfile();
  if (existing && existing.username !== username.toLowerCase()) {
    bannerEl.textContent = i18n.t("singleAccountBlocked");
    return;
  }
  if (!(await acquireTabLockForAction())) return;
  authInFlight = true;
  send({
    type: "online_sign_in",
    apiBaseUrl,
    username,
    password: passInput.value,
    deviceLabel: navigator.userAgent.slice(0, 48),
    clientWasmUrl,
    kdfWasmUrl,
  });
});

registerInviteBtn.addEventListener("click", async () => {
  if (authInFlight) return;
  bannerEl.textContent = "";
  const inviteToken = authInviteInput.value.trim();
  const username = authUserInput.value.trim();
  if (!inviteToken || !username || !passInput.value) {
    bannerEl.textContent = i18n.t("err_invalid_register_body");
    return;
  }
  if (profileGuard.getActiveProfile()) {
    bannerEl.textContent = i18n.t("singleAccountBlocked");
    return;
  }
  if (!(await acquireTabLockForAction())) return;
  authInFlight = true;
  send({
    type: "register_with_invite",
    apiBaseUrl,
    inviteToken,
    username,
    password: passInput.value,
    deviceLabel: navigator.userAgent.slice(0, 48),
    clientWasmUrl,
    kdfWasmUrl,
  });
});

// Main Vault Container (hidden while locked)
const vaultShell = el("div", { className: "vault-shell" });
vaultShell.hidden = true;

// A17 Restore Read-Only banner
const a17Banner = el("div", { className: "reminder-banner" });
a17Banner.hidden = true;

// §5 / B5 Non-blocking 7-day Backup Reminder Banner
const reminderBanner = el("div", { className: "reminder-banner" });
reminderBanner.hidden = true;

// Search & Filter Card
const searchCard = el("section", { className: "card" });
const searchInput = el("input", { placeholder: i18n.t("searchPlaceholder") });
const filterRow = el("div", { className: "row" });
const typeSelect = document.createElement("select");
const favOnlyLabel = el("label", { className: "checkbox-row" });
const favOnlyCheck = el("input", { type: "checkbox" });
const favOnlySpan = el("span", { text: i18n.t("favoritesOnly") });
favOnlyLabel.append(favOnlyCheck, favOnlySpan);

const newTypeSelect = document.createElement("select");
const newEntryBtn = el("button", { className: "primary", text: i18n.t("newEntry") });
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
const entriesHeading = el("h2", { text: i18n.t("entriesHeading") });
const entryList = el("ul", { className: "list" });
listCard.append(entriesHeading, entryList);

// Dynamic workspace (Detail, Editor, Bank Manager, Backup/Restore, Timers, or Diagnostics)
const workspaceSlot = el("div");

vaultShell.append(
  a17Banner,
  reminderBanner,
  searchCard,
  draftsCard,
  recentsCard,
  listCard,
  workspaceSlot,
);
rootEl.append(header, connectCard, vaultShell);

function populateLocalizedChrome(): void {
  document.documentElement.lang = i18n.getLocale();
  h1.textContent = i18n.t("appTitle");
  if (!workerInitialized) {
    statusLine.textContent = i18n.t(allowTestBootstrap ? "notConnectedStaging" : "notConnected");
  }
  passInput.placeholder = i18n.t("masterPassPlaceholder");
  onlineAuthSummary.textContent = i18n.t("onlineAuthSummary");
  authUserInput.placeholder = i18n.t("usernamePlaceholder");
  authInviteInput.placeholder = i18n.t("inviteTokenPlaceholder");
  onlineSignInBtn.textContent = i18n.t("onlineSignInBtn");
  registerInviteBtn.textContent = i18n.t("registerInviteBtn");
  privacyCurtain.textContent = i18n.t("privacyCurtain");
  bootstrapBtn.textContent = i18n.t("bootstrapBtn");
  unlockBtn.textContent = i18n.t("unlockBtn");
  unlockDeviceAuthBtn.textContent = i18n.t("unlockDeviceAuthBtn");
  lockBtn.textContent = i18n.t("lockBtn");
  offlineToggle.textContent = isOnline ? i18n.t("online") : i18n.t("offline");
  syncBtn.textContent = i18n.t("syncNow");
  banksBtn.textContent = i18n.t("banksBtn");
  backupBtn.textContent = i18n.t("backupBtn");
  deviceAuthBtn.textContent = i18n.t("deviceAuthBtn");
  settingsBtn.textContent = i18n.t("timersBtn");
  diagBtn.textContent = i18n.t("diagnosticsBtn");
  signOutBtn.textContent = i18n.t("signOutBtn");
  searchInput.placeholder = i18n.t("searchPlaceholder");
  favOnlySpan.textContent = i18n.t("favoritesOnly");
  newEntryBtn.textContent = i18n.t("newEntry");
  entriesHeading.textContent = i18n.t("entriesHeading");
  signOutTitle.textContent = i18n.t("signOutTitle");
  signOutCancelBtn.textContent = i18n.t("cancelBtn");
  signOutDiscardBtn.textContent = i18n.t("signOutDiscardBtn");
  langLabelSpan.textContent = i18n.t("languageLabel");
  langSelect.ariaLabel = i18n.t("languageLabel");
  themeLabelSpan.textContent = i18n.t("themeLabel");
  themeSelect.ariaLabel = i18n.t("themeLabel");

  const prevLang = i18n.getPreference();
  langSelect.replaceChildren();
  for (const [val, key] of [
    ["system", "langSystem"],
    ["en", "langEn"],
    ["ru", "langRu"],
  ] as const) {
    const o = document.createElement("option");
    o.value = val;
    o.textContent = i18n.t(key);
    langSelect.append(o);
  }
  langSelect.value = prevLang;

  const prevTheme = themeCtrl.getPreference();
  themeSelect.replaceChildren();
  for (const [val, key] of [
    ["system", "themeSystem"],
    ["light", "themeLight"],
    ["dark", "themeDark"],
  ] as const) {
    const o = document.createElement("option");
    o.value = val;
    o.textContent = i18n.t(key);
    themeSelect.append(o);
  }
  themeSelect.value = prevTheme;

  const prevType = typeSelect.value;
  typeSelect.replaceChildren();
  const allOpt = document.createElement("option");
  allOpt.value = "";
  allOpt.textContent = i18n.t("allTypes");
  typeSelect.append(allOpt);
  for (const t of ENTRY_TYPES) {
    const o = document.createElement("option");
    o.value = t.id;
    o.textContent = i18n.entryTypeLabel(t.id);
    typeSelect.append(o);
  }
  typeSelect.value = prevType;

  const prevNewType = newTypeSelect.value || "WebsiteLogin";
  newTypeSelect.replaceChildren();
  for (const t of ENTRY_TYPES) {
    const o = document.createElement("option");
    o.value = t.id;
    o.textContent = `+ ${i18n.entryTypeLabel(t.id)}`;
    newTypeSelect.append(o);
  }
  newTypeSelect.value = prevNewType;
}

populateLocalizedChrome();

langSelect.addEventListener("change", () => {
  i18n.setPreference(langSelect.value as LocalePreference);
  populateLocalizedChrome();
  if (showingSettings && isUnlocked) renderTimerSettingsPanel();
  if (showingDeviceAuthPanel && isUnlocked) renderDeviceAuthPanel();
  if (isUnlocked) sendSearch();
});

themeSelect.addEventListener("change", () => {
  themeCtrl.setPreference(themeSelect.value as ThemePreference);
});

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
  activeBackupHandle = null;
  showingBankManager = false;
  showingSettings = false;
  showingDeviceAuthPanel = false;
  pendingDeviceAuthExportArgs = null;
  workspaceSlot.replaceChildren();
}

function maskVisibleSecretsOnly(): void {
  activeDetailHandle?.maskAllSecrets();
  activeEditorHandle?.maskAllSecrets();
  pwGenDialog.closeAndDiscard();
  cameraGuard.stopAll();
  activeDeviceAuthAbort?.abort();
  activeDeviceAuthAbort = null;
  send({ type: "card_ocr_cancel" });
}

// B12/R7: Immediately hide secrets & stop camera on app switch; evaluate wall-clock timeout on return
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
  offlineToggle.textContent = i18n.t("online");
  syncControlVisibility();
  if (workerInitialized) send({ type: "set_online", online: true });
});
window.addEventListener("offline", () => {
  isOnline = false;
  offlineToggle.textContent = i18n.t("offline");
  syncControlVisibility();
  if (workerInitialized) send({ type: "set_online", online: false });
});

searchInput.addEventListener("input", sendSearch);
typeSelect.addEventListener("change", sendSearch);
favOnlyCheck.addEventListener("change", sendSearch);

newEntryBtn.addEventListener("click", () => {
  if (currentMode !== "Unlocked") {
    bannerEl.textContent = i18n.t("err_edits_blocked");
    return;
  }
  pendingNewEntryType = newTypeSelect.value as vault_domain_EntryType;
  send({ type: "list_selectable_banks", currentCardBankId: null });
});

bootstrapBtn.addEventListener("click", async () => {
  bannerEl.textContent = "";
  const resp = await fetch(`${apiBaseUrl}/api/test/bootstrap`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ deviceLabel: "slice1c-browser" }),
  });
  if (!resp.ok) {
    bannerEl.textContent = `Bootstrap failed (${resp.status})`;
    return;
  }
  const data = (await resp.json()) as { accountId: string; deviceAuthId: string; token: string };
  const admit = profileGuard.admitAccount({
    accountId: data.accountId,
    username: "synthetic-demo",
    deviceAuthId: data.deviceAuthId,
    apiBaseUrl,
    bearerToken: data.token,
  });
  if (!admit.ok) {
    bannerEl.textContent = i18n.t("singleAccountBlocked");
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
  if (authInFlight) return;
  bannerEl.textContent = "";
  if (!passInput.value) return;
  if (!(await acquireTabLockForAction())) return;
  authInFlight = true;
  send({ type: "unlock", password: passInput.value, memoryKib: 32768 });
});

unlockDeviceAuthBtn.addEventListener("click", async () => {
  if (authInFlight) return;
  bannerEl.textContent = "";
  if (!deviceAuthProbe.verified) {
    bannerEl.textContent = i18n.t("err_device_auth_unverified_environment");
    return;
  }
  if (!(await acquireTabLockForAction())) return;
  authInFlight = true;
  send({ type: "device_auth_unlock_begin", environmentVerified: deviceAuthProbe.verified });
});

lockBtn.addEventListener("click", () => {
  authInFlight = false;
  maskVisibleSecretsOnly();
  clearWorkspace();
  send({ type: "lock" });
  releaseTabLock();
});

offlineToggle.addEventListener("click", () => {
  isOnline = !isOnline;
  offlineToggle.textContent = isOnline ? i18n.t("online") : i18n.t("offline");
  syncControlVisibility();
  if (workerInitialized) send({ type: "set_online", online: isOnline });
});

syncBtn.addEventListener("click", () => send({ type: "sync_now" }));

banksBtn.addEventListener("click", () => {
  if (!isUnlocked) return;
  clearWorkspace();
  showingBankManager = true;
  renderBankPanel();
});

backupBtn.addEventListener("click", () => {
  if (!isUnlocked) return;
  openBackupPanel();
});

deviceAuthBtn.addEventListener("click", () => {
  if (!isUnlocked) return;
  clearWorkspace();
  showingDeviceAuthPanel = true;
  renderDeviceAuthPanel();
});

settingsBtn.addEventListener("click", () => {
  if (!isUnlocked) return;
  clearWorkspace();
  showingSettings = true;
  renderTimerSettingsPanel();
});

diagBtn.addEventListener("click", () => {
  send({ type: "get_diagnostics" });
});

signOutBtn.addEventListener("click", () => {
  send({ type: "check_sign_out" });
});

function openBackupPanel(): void {
  clearWorkspace();
  activeBackupHandle = renderBackupRestorePanel({
    i18n,
    backupMeta: latestBackupMeta,
    hasPendingExportConfirm,
    canRestoreOnline: isOnline && currentMode === "Unlocked",
    canExportWithDeviceAuth: deviceAuthEnrolled && deviceAuthProbe.verified,
    onCheckBackupPassword: (password, confirmPassword) =>
      send({ type: "check_backup_password", password, confirmPassword }),
    onExportEncrypted: (masterPassword, filePassword, confirmFilePassword) =>
      send({ type: "export_backup_encrypted", masterPassword, filePassword, confirmFilePassword }),
    onExportPlaintext: (masterPassword, plaintextWarningAccepted) =>
      send({ type: "export_backup_plaintext", masterPassword, plaintextWarningAccepted }),
    onExportEncryptedWithDeviceAuth: (filePassword, confirmFilePassword) => {
      pendingDeviceAuthExportArgs = { mode: "encrypted", filePassword, confirmFilePassword };
      send({
        type: "device_auth_export_begin",
        environmentVerified: deviceAuthProbe.verified,
        mode: "encrypted",
      });
    },
    onExportPlaintextWithDeviceAuth: (plaintextWarningAccepted) => {
      pendingDeviceAuthExportArgs = { mode: "plaintext", plaintextWarningAccepted };
      send({
        type: "device_auth_export_begin",
        environmentVerified: deviceAuthProbe.verified,
        mode: "plaintext",
      });
    },
    onConfirmSaved: () => send({ type: "confirm_backup_saved" }),
    onInspectBackup: (fileJson) => send({ type: "inspect_backup", fileJson }),
    onValidateBackup: (fileJson, filePassword) =>
      send({ type: "validate_backup", fileJson, filePassword }),
    onRestoreOnline: (backup, lossWarningAccepted, masterPassword) =>
      send({ type: "restore_backup", backup, lossWarningAccepted, masterPassword }),
    onReconfirmRestore: (currentContentRevision, masterPassword) =>
      send({ type: "reconfirm_restore", currentContentRevision, masterPassword }),
    onCancelRestore: () => send({ type: "cancel_restore" }),
    onClose: clearWorkspace,
  });
  workspaceSlot.replaceChildren(activeBackupHandle.element);
}

function syncControlVisibility(): void {
  const hasAccount = workerInitialized && currentMode !== "SignedOut" && currentMode !== "Wiping";
  const isWiping = workerInitialized && currentMode === "Wiping";
  const canUnlock = hasAccount && currentMode === "Locked";
  const canOnlineReSignIn = hasAccount && currentMode === "RequiresOnlineSignIn";
  const canSync = hasAccount && isOnline && currentMode !== "RequiresOnlineSignIn";
  const canEdit = isUnlocked && currentMode === "Unlocked";
  const showDisconnected = !hasAccount && !isWiping && !initializingProfile;

  const hasPass = passInput.value.length > 0;
  const hasUser = authUserInput.value.trim().length > 0;
  const hasInvite = authInviteInput.value.trim().length > 0;

  passInput.hidden = !(showDisconnected || canUnlock || canOnlineReSignIn);

  bootstrapBtn.hidden = !(showDisconnected && allowTestBootstrap);
  unlockBtn.hidden = !(canUnlock && hasPass);
  unlockDeviceAuthBtn.hidden = !(
    canUnlock &&
    deviceAuthEnrolled &&
    deviceAuthProbe.verified
  );
  lockBtn.hidden = !isUnlocked;
  offlineToggle.hidden = !hasAccount;
  syncBtn.hidden = !canSync;
  banksBtn.hidden = !isUnlocked;
  backupBtn.hidden = !isUnlocked;
  deviceAuthBtn.hidden = !(isUnlocked && (currentMode === "Unlocked" || deviceAuthEnrolled));
  settingsBtn.hidden = !isUnlocked;
  diagBtn.hidden = !isUnlocked;
  signOutBtn.hidden = !hasAccount;

  const showOnlineAuth = showDisconnected || canOnlineReSignIn;
  onlineAuthDetails.hidden = !showOnlineAuth;
  authInviteInput.hidden = !showDisconnected;
  onlineSignInBtn.hidden = !(showOnlineAuth && hasUser && hasPass);
  registerInviteBtn.hidden = !(showDisconnected && hasUser && hasInvite && hasPass);
  if (canOnlineReSignIn) {
    onlineAuthDetails.open = true;
  }

  newTypeSelect.hidden = !canEdit;
  newEntryBtn.hidden = !canEdit;
  activeBackupHandle?.setCanRestoreOnline(isOnline && currentMode === "Unlocked");
}

passInput.addEventListener("input", () => {
  passInputTouchedByUser = true;
  syncControlVisibility();
});
for (const inp of [authUserInput, authInviteInput] as const) {
  inp.addEventListener("input", () => {
    onlineAuthTouchedByUser = true;
    syncControlVisibility();
  });
}
onlineAuthDetails.addEventListener("toggle", () => {
  if (allowTestBootstrap) {
    onlineAuthTouchedByUser = true;
  }
});

syncControlVisibility();

function renderDeviceAuthPanel(): void {
  const card = el("section", { className: "card" });
  const top = el("div", { className: "row space-between" });
  top.append(el("h2", { text: i18n.t("deviceAuthTitle") }));
  const closeBtn = el("button", { text: i18n.t("closeBtn") });
  closeBtn.addEventListener("click", clearWorkspace);
  top.append(closeBtn);
  card.append(top);

  const statusText = deviceAuthEnrolled
    ? i18n.t("deviceAuthStatusEnrolled", { platform: deviceAuthProbe.platform })
    : i18n.t("deviceAuthStatusOff");
  card.append(el("p", { className: "muted", text: statusText }));

  if (!deviceAuthProbe.verified) {
    card.append(
      el("p", {
        className: "banner-warn",
        text: i18n.t("deviceAuthUnverifiedNote", { reason: deviceAuthProbe.reason }),
      }),
    );
  }

  if (deviceAuthEnrolled) {
    // A15: Disabling while unlocked requires NO extra password or OS check
    const disableBtn = el("button", { className: "danger", text: i18n.t("deviceAuthDisableBtn") });
    disableBtn.addEventListener("click", () => {
      send({ type: "device_auth_disable" });
    });
    card.append(disableBtn);
  } else if (deviceAuthProbe.verified && currentMode === "Unlocked") {
    const form = el("div", { className: "form-grid" });
    const pwInput = el("input", {
      type: "password",
      placeholder: i18n.t("freshMasterPasswordLabel"),
    });
    const pinLbl = el("label", { className: "checkbox-row" });
    const pinChk = el("input", { type: "checkbox" });
    pinLbl.append(pinChk, el("span", { text: i18n.t("deviceAuthPinDisclosure") }));
    const enableBtn = el("button", { className: "primary", text: i18n.t("deviceAuthEnableBtn") });
    enableBtn.addEventListener("click", () => {
      bannerEl.textContent = "";
      send({
        type: "device_auth_start_enroll",
        masterPassword: pwInput.value,
        environmentVerified: deviceAuthProbe.verified,
        pinRiskDisclosed: pinChk.checked,
      });
      pwInput.value = "";
    });
    form.append(pwInput, pinLbl, enableBtn);
    card.append(form);
  }

  workspaceSlot.replaceChildren(card);
}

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
  card.append(el("h2", { text: i18n.t("timersPanelTitle") }));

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
  const saveBtn = el("button", { className: "primary", text: i18n.t("saveBtn") });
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
  const closeBtn = el("button", { text: i18n.t("closeBtn") });
  closeBtn.addEventListener("click", clearWorkspace);
  row.append(saveBtn, closeBtn);

  card.append(
    el("label", { text: i18n.t("idleTimeoutLabel") }),
    idleSelect,
    el("label", { text: i18n.t("backgroundTimeoutLabel") }),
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
        text: `${i18n.entryTypeLabel(item.entryType)}${item.subtitle ? ` · ${item.subtitle}` : ""}`,
      }),
    );
    const openBtn = el("button", { text: i18n.t("openBtn") });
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
      send({ type: "card_ocr_cancel" });
      send({ type: "discard_draft", draftId });
      clearWorkspace();
    },
    onOpenPasswordGenerator: () => pwGenDialog.open(),
    onScanCardPhoto: async (file, sideHint) => {
      const startedEpoch = currentSessionEpoch;
      try {
        const { buffer } = await decodeImageSourceToTransientRgba(file);
        // B12: Accept selected photo ONLY if vault stayed unlocked across the exact same session epoch!
        if (!cameraGuard.canAcceptSelectedPhoto(startedEpoch, currentSessionEpoch, isUnlocked)) {
          buffer.rgba.fill(0);
          bannerEl.textContent = i18n.t("err_ocr_photo_rejected_locked");
          return;
        }
        const transferCopy = new Uint8ClampedArray(buffer.rgba.length);
        transferCopy.set(buffer.rgba);
        const transferBuf = transferCopy.buffer;
        buffer.rgba.fill(0);
        send(
          {
            type: "card_ocr_scan",
            width: buffer.width,
            height: buffer.height,
            rgbaBuffer: transferBuf,
            sideHint,
          },
          [transferBuf],
        );
      } catch {
        bannerEl.textContent = i18n.t("ocrNoMatchNote");
      }
    },
    onScanCardCamera:
      typeof navigator !== "undefined" && Boolean(navigator.mediaDevices?.getUserMedia)
        ? async (sideHint) => {
            if (!navigator.mediaDevices?.getUserMedia) {
              bannerEl.textContent = i18n.t("ocrNoMatchNote");
              return;
            }
            const startedEpoch = currentSessionEpoch;
            try {
              const stream = await navigator.mediaDevices.getUserMedia({
                video: { facingMode: "environment" },
                audio: false,
              });
              cameraGuard.registerStream(stream);
              const video = document.createElement("video");
              video.srcObject = stream;
              video.muted = true;
              await video.play();
              const { buffer } = await decodeImageSourceToTransientRgba(video);
              video.pause();
              video.srcObject = null;
              cameraGuard.stopAll();
              if (!cameraGuard.canAcceptSelectedPhoto(startedEpoch, currentSessionEpoch, isUnlocked)) {
                buffer.rgba.fill(0);
                bannerEl.textContent = i18n.t("err_ocr_photo_rejected_locked");
                return;
              }
              const transferCopy = new Uint8ClampedArray(buffer.rgba.length);
              transferCopy.set(buffer.rgba);
              const transferBuf = transferCopy.buffer;
              buffer.rgba.fill(0);
              send(
                {
                  type: "card_ocr_scan",
                  width: buffer.width,
                  height: buffer.height,
                  rgbaBuffer: transferBuf,
                  sideHint,
                },
                [transferBuf],
              );
            } catch {
              cameraGuard.stopAll();
            }
          }
        : undefined,
    onDiscardCardOcr: () => {
      send({ type: "card_ocr_clear_suggestion" });
    },
  });
  workspaceSlot.replaceChildren(activeEditorHandle.element);
}

worker.onmessage = (event: MessageEvent<WorkerMessage>) => {
  const msg = event.data;
  if (msg.type === "error") {
    initializingProfile = false;
    authInFlight = false;
    if (!isUnlocked) {
      releaseTabLock();
    }
    syncControlVisibility();
    bannerEl.textContent = i18n.translateError(msg.code);
    return;
  }

  if (msg.type === "auth_completed") {
    const admit = profileGuard.admitAccount({
      accountId: msg.accountId,
      username: msg.username,
      deviceAuthId: msg.deviceAuthId,
      apiBaseUrl: msg.apiBaseUrl,
      bearerToken: msg.bearerToken,
      kdfSalt: msg.kdfSalt,
      kdfMemoryKib: msg.kdfMemoryKib,
      kdfIterations: msg.kdfIterations,
      kdfParallelism: msg.kdfParallelism,
      passwordVersion: msg.passwordVersion,
      wrappedVaultKey: msg.wrappedVaultKey,
    });
    if (!admit.ok) {
      bannerEl.textContent = i18n.t("singleAccountBlocked");
    } else {
      authInviteInput.value = "";
      onlineAuthDetails.open = false;
    }
    return;
  }

  if (msg.type === "visibility_result") {
    isUnlocked = msg.unlocked;
    if (!msg.unlocked) {
      authInFlight = false;
      privacyCurtain.hidden = true;
      clearWorkspace();
      releaseTabLock();
    } else {
      privacyCurtain.hidden = msg.privacyHidden;
    }
    syncControlVisibility();
    return;
  }

  if (msg.type === "password_generated") {
    pwGenDialog.showResult(msg);
    return;
  }

  if (msg.type === "backup_password_checked") {
    activeBackupHandle?.showPasswordPolicy(msg.policy, msg.matches);
    return;
  }

  if (msg.type === "backup_exported") {
    activeBackupHandle?.showExportedFile(msg);
    return;
  }

  if (msg.type === "backup_header") {
    activeBackupHandle?.showHeaderInfo(msg.header);
    return;
  }

  if (msg.type === "backup_validated") {
    activeBackupHandle?.showValidationResult(msg);
    return;
  }

  if (msg.type === "restore_result") {
    activeBackupHandle?.showRestoreResult(msg.result);
    return;
  }

  if (msg.type === "card_ocr_suggestion") {
    const note = msg.metrics ? `${msg.metrics.inferenceMs}ms` : undefined;
    activeEditorHandle?.showCardOcrSuggestion(msg.suggestion, note);
    return;
  }

  if (msg.type === "device_auth_enroll_challenge") {
    if (!msg.ok || msg.opId === undefined || msg.epoch === undefined || !msg.prfSaltB64 || !msg.accountId) {
      bannerEl.textContent = i18n.translateError(msg.code ?? "device_auth_enroll_cancelled");
      return;
    }
    activeDeviceAuthAbort?.abort();
    const ac = new AbortController();
    activeDeviceAuthAbort = ac;
    const profile = profileGuard.getActiveProfile();
    deviceAuthProvider
      .enroll({
        accountId: msg.accountId,
        username: profile?.username ?? "vault-member",
        prfSaltB64: msg.prfSaltB64,
        signal: ac.signal,
      })
      .then((res) => {
        if (activeDeviceAuthAbort === ac) activeDeviceAuthAbort = null;
        if (!res.ok) {
          bannerEl.textContent = i18n.translateError(res.code);
          send({
            type: "device_auth_finish_enroll",
            opId: msg.opId!,
            epoch: msg.epoch!,
            ok: false,
          });
          return;
        }
        send({
          type: "device_auth_finish_enroll",
          opId: msg.opId!,
          epoch: msg.epoch!,
          ok: true,
          credentialIdB64: res.credentialIdB64,
          prfSaltB64: msg.prfSaltB64!,
          prfOutputB64: res.prfOutputB64,
          environmentId: deviceAuthProbe.platform,
        });
      });
    return;
  }

  if (msg.type === "device_auth_enroll_result") {
    bannerEl.textContent = i18n.translateError(
      msg.ok ? "device_auth_enrolled" : (msg.code ?? "device_auth_enroll_cancelled"),
    );
    return;
  }

  if (msg.type === "device_auth_unlock_challenge") {
    if (!msg.ok || !msg.credentialIdB64 || !msg.prfSaltB64) {
      authInFlight = false;
      releaseTabLock();
      bannerEl.textContent = i18n.translateError(msg.code ?? "device_auth_not_enrolled");
      return;
    }
    activeDeviceAuthAbort?.abort();
    const ac = new AbortController();
    activeDeviceAuthAbort = ac;
    deviceAuthProvider
      .authenticate({
        credentialIdB64: msg.credentialIdB64,
        prfSaltB64: msg.prfSaltB64,
        signal: ac.signal,
      })
      .then((res) => {
        if (activeDeviceAuthAbort === ac) activeDeviceAuthAbort = null;
        if (!res.ok) {
          authInFlight = false;
          releaseTabLock();
          bannerEl.textContent = i18n.translateError(res.code);
          return;
        }
        send({
          type: "device_auth_unlock_complete",
          prfOutputB64: res.prfOutputB64,
          environmentVerified: deviceAuthProbe.verified,
        });
      });
    return;
  }

  if (msg.type === "device_auth_export_challenge") {
    const args = pendingDeviceAuthExportArgs;
    pendingDeviceAuthExportArgs = null;
    if (!msg.ok || !msg.credentialIdB64 || !msg.prfSaltB64 || !args) {
      bannerEl.textContent = i18n.translateError(msg.code ?? "device_auth_not_enrolled");
      return;
    }
    activeDeviceAuthAbort?.abort();
    const ac = new AbortController();
    activeDeviceAuthAbort = ac;
    deviceAuthProvider
      .authenticate({
        credentialIdB64: msg.credentialIdB64,
        prfSaltB64: msg.prfSaltB64,
        signal: ac.signal,
      })
      .then((res) => {
        if (activeDeviceAuthAbort === ac) activeDeviceAuthAbort = null;
        if (!res.ok) {
          bannerEl.textContent = i18n.translateError(res.code);
          return;
        }
        if (args.mode === "encrypted") {
          send({
            type: "export_backup_encrypted",
            deviceAuthPrfOutputB64: res.prfOutputB64,
            environmentVerified: deviceAuthProbe.verified,
            filePassword: args.filePassword,
            confirmFilePassword: args.confirmFilePassword,
          });
        } else {
          send({
            type: "export_backup_plaintext",
            deviceAuthPrfOutputB64: res.prfOutputB64,
            environmentVerified: deviceAuthProbe.verified,
            plaintextWarningAccepted: args.plaintextWarningAccepted,
          });
        }
      });
    return;
  }

  if (msg.type === "diagnostics") {
    clearWorkspace();
    workspaceSlot.replaceChildren(
      renderDiagnosticsPanel({
        i18n,
        snapshot: msg.snapshot,
        onCopy: (text) => {
          navigator.clipboard?.writeText(text).catch(() => undefined);
          bannerEl.textContent = i18n.t("copiedNotice", { label: i18n.t("diagnosticsBtn") });
        },
        onClose: clearWorkspace,
      }),
    );
    return;
  }

  if (msg.type === "sign_out_check") {
    if (!msg.check.requiresConfirmation) {
      authInFlight = false;
      send({ type: "sign_out", confirmDiscard: true });
      profileGuard.clearProfile();
      releaseTabLock();
    } else {
      signOutBody.textContent = i18n.t("signOutCounts", {
        outbox: msg.check.outboxCount,
        drafts: msg.check.draftCount,
      });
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
        bannerEl.textContent = i18n.t("copiedNotice", { label });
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
      bannerEl.textContent = "";
      clearWorkspace();
      return;
    }
    if (msg.decision?.kind === "RequireOutdatedConfirm" && activeEditorHandle) {
      const d = activeEditorHandle.getCurrentDraft();
      bannerEl.textContent = i18n.t("draftOutdatedWarn");
      send({ type: "open_draft", draftId: d.draftId });
    } else if (msg.decision?.kind === "RequireDeletedAction" && activeEditorHandle) {
      const d = activeEditorHandle.getCurrentDraft();
      bannerEl.textContent = i18n.t("draftDeletedWarn");
      send({ type: "open_draft", draftId: d.draftId });
    } else if (msg.decision?.kind === "Rejected") {
      bannerEl.textContent = i18n.translateError(msg.decision.code);
    } else if (msg.txConflict) {
      bannerEl.textContent = `Concurrent change (${msg.txConflict})`;
    }
    return;
  }

  if (msg.type === "state") {
    initializingProfile = false;
    isUnlocked = msg.unlocked;
    if (msg.unlocked) {
      authInFlight = false;
    }
    currentMode = msg.state.mode;
    workerInitialized = msg.state.mode !== "SignedOut";
    currentSessionEpoch = msg.state.sessionEpoch;
    deviceAuthEnrolled = msg.deviceAuthEnrolled;
    latestLockPolicy = msg.lockPolicy;
    latestBackupMeta = msg.backupMeta;
    hasPendingExportConfirm = msg.hasPendingExportConfirm;
    vaultShell.hidden = !msg.unlocked;
    syncControlVisibility();
    if (showingDeviceAuthPanel && msg.unlocked) {
      renderDeviceAuthPanel();
    }
    if (!msg.unlocked) {
      privacyCurtain.hidden = true;
      clearWorkspace();
      if (!authInFlight) {
        releaseTabLock();
      }
    }
    if (msg.state.mode === "SignedOut") {
      authInFlight = false;
      profileGuard.clearProfile();
      releaseTabLock();
    }

    // A17 RestoreReadOnly non-blocking notice
    a17Banner.hidden = msg.state.mode !== "RestoreReadOnly";
    if (!a17Banner.hidden) {
      a17Banner.replaceChildren(el("span", { text: i18n.t("restoreReadOnlyNotice") }));
    }

    // §5 / B5 / R8 Non-blocking 7-day backup reminder banner
    reminderBanner.hidden = !msg.backupReminder.showReminder;
    if (msg.backupReminder.showReminder) {
      reminderBanner.replaceChildren(
        el("span", {
          text: i18n.t("backupReminderText", { days: msg.backupReminder.daysSinceBaseline }),
        }),
      );
      const actRow = el("div", { className: "row" });
      const nowBtn = el("button", { className: "primary", text: i18n.t("backupNowBtn") });
      nowBtn.addEventListener("click", openBackupPanel);
      const snoozeBtn = el("button", { text: i18n.t("remindLaterBtn") });
      snoozeBtn.addEventListener("click", () => send({ type: "snooze_backup_reminder" }));
      actRow.append(nowBtn, snoozeBtn);
      reminderBanner.append(actRow);
    }

    const kdfInfo =
      msg.kdfMs !== undefined ? ` | Argon2id: ${msg.kdfMs}ms (${msg.kdfPeakMiB} MiB)` : "";
    statusLine.textContent =
      `Mode: ${msg.state.mode} | Gen: ${msg.state.generation} | Seq: ${msg.state.lastSeq} | ` +
      `Outbox: ${msg.state.outboxCount} | Poll: ${Math.round(msg.nextPollDelayMs / 1000)}s | ` +
      `Backup: ${msg.backupCovered ? "✓" : "!"}` +
      kdfInfo;

    if (msg.banks) {
      latestBanks = msg.banks;
      if (showingBankManager) renderBankPanel();
    }
    if (msg.draftStatuses) {
      latestDraftStatuses = msg.draftStatuses;
      draftsCard.hidden = latestDraftStatuses.length === 0;
      if (latestDraftStatuses.length > 0) {
        draftsCard.replaceChildren(
          el("h2", { text: i18n.t("draftsHeading", { count: latestDraftStatuses.length }) }),
        );
        const ul = el("ul", { className: "list" });
        for (const ds of latestDraftStatuses) {
          const li = el("li", { className: "row space-between" });
          const note =
            ds.conflict.kind === "Deleted"
              ? i18n.t("draftDeletedWarn")
              : ds.conflict.kind === "Outdated"
                ? i18n.t("draftOutdatedWarn")
                : ds.targetEntryId
                  ? i18n.t("resumeDraftBtn")
                  : i18n.t("newEntry");
          li.append(el("span", { text: note }));
          const resumeBtn = el("button", { text: i18n.t("openDraftBtn") });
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
        recentsCard.replaceChildren(el("h2", { text: i18n.t("recentHeading") }), ul);
      }
    }
    if (msg.items) {
      renderEntryListRows(entryList, msg.items);
    }
  }
};

// Probe Gate 2 verified WebAuthn PRF environment on startup (never enables automatically!)
deviceAuthProvider.probeEnvironment().then((probe) => {
  deviceAuthProbe = probe;
  syncControlVisibility();
  if (showingDeviceAuthPanel && isUnlocked) {
    renderDeviceAuthPanel();
  }
});

// Auto-initialize Worker for an already signed-in single-account browser profile (cold reload / offline open!)
const existingLocalProfile = profileGuard.getActiveProfile();

// Probe non-secret server capability (/api/health): fail-closed to production mode (bootstrap hidden, blank password)
fetch(`${apiBaseUrl}/api/health`)
  .then((r) => (r.ok ? (r.json() as Promise<{ allowTestBootstrap?: unknown }>) : null))
  .then((data) => {
    allowTestBootstrap = data?.allowTestBootstrap === true;
    if (allowTestBootstrap) {
      if (!existingLocalProfile && !workerInitialized && !passInputTouchedByUser && passInput.value === "") {
        passInput.value = "SyntheticЁMaster#2026!";
      }
      if (!onlineAuthTouchedByUser && currentMode !== "RequiresOnlineSignIn") {
        onlineAuthDetails.open = false;
      }
    }
    if (!workerInitialized) {
      statusLine.textContent = i18n.t(allowTestBootstrap ? "notConnectedStaging" : "notConnected");
    }
    syncControlVisibility();
  })
  .catch(() => {
    // Offline or unreachable: stay fail-closed in production mode
  });

if (existingLocalProfile) {
  initializingProfile = true;
  syncControlVisibility();
  send({
    type: "init",
    apiBaseUrl: existingLocalProfile.apiBaseUrl,
    accountId: existingLocalProfile.accountId,
    deviceAuthId: existingLocalProfile.deviceAuthId,
    bearerToken: existingLocalProfile.bearerToken ?? "",
    clientWasmUrl,
    kdfWasmUrl,
    ...(existingLocalProfile.kdfSalt ? { kdfSalt: existingLocalProfile.kdfSalt } : {}),
    ...(existingLocalProfile.kdfMemoryKib !== undefined ? { kdfMemoryKib: existingLocalProfile.kdfMemoryKib } : {}),
    ...(existingLocalProfile.kdfIterations !== undefined ? { kdfIterations: existingLocalProfile.kdfIterations } : {}),
    ...(existingLocalProfile.kdfParallelism !== undefined ? { kdfParallelism: existingLocalProfile.kdfParallelism } : {}),
    ...(existingLocalProfile.passwordVersion !== undefined ? { passwordVersion: existingLocalProfile.passwordVersion } : {}),
    ...(existingLocalProfile.wrappedVaultKey ? { wrappedVaultKey: existingLocalProfile.wrappedVaultKey } : {}),
  });
}
