import "./assets/onest/onest.css";
import "./ui/icons.css";
import "./styles.css";
import "./themes/ocean.css";
import "./themes/paper.css";
import "./themes/peach.css";
import "./themes/sunset-card.css";
import "./themes/terminal.css";
import "./themes/violet-oled.css";
import "./ui/shell.css";
import "./ui/tags.css";
import "./ui/entries.css";
import "./ui/authScreens.css";
import "./ui/accountPanels.css";
import "./ui/familyPanel.css";
import { renderDevicesPanel, renderPasswordPanel } from "./ui/accountPanels.ts";
import { renderFamilyPanel } from "./ui/familyPanel.ts";
import type { AccessPanel, AccessCall, AccessResult } from "./access.ts";
import { createAuthScreens } from "./ui/authScreens.ts";
import { clearLegacyTrialStorage, deviceNotice, enrollmentFeedback } from "./ui/deviceEnrollment.ts";
import { createCopyAction, selectRows, type VaultTab } from "./ui/vaultActions.ts";
import clientWasmUrl from "../../generated/ak0/ClientCore/ClientCore.wasm?url";
import kdfWasmUrl from "../../generated/ak0/Kdf/ak0_wasm_kdf.wasm?url";
import type {
  vault_domain_DraftConflictStatus,
  vault_domain_DraftPayload,
  vault_domain_EntryListItem,
  vault_domain_EntryType,
  vault_domain_IndexedBank,
  vault_domain_LockTimerPolicy,
} from "../../generated/ak0/ClientCore/ClientCore.ts";
import { getAppInstallController } from "./adapters/appInstall.ts";
import { decodeImageSourceToTransientRgba } from "./adapters/cardOcr.ts";
import { openCardCamera } from "./ui/cardCamera.ts";
import { entryTranslator } from "./ui/entryLabels.ts";
import {
  WebAuthnPrfDeviceAuthProvider,
  type DeviceAuthEnvironmentProbe,
} from "./adapters/deviceAuth.ts";
import { DEFAULT_BACKUP_META, type BackupReminderMeta } from "./adapters/idb.ts";
import { CameraSafetyGuard, SingleAccountProfileGuard, deviceLabel, invitationCode } from "./adapters/profile.ts";
import { tryAcquireExclusiveUnlockLock, type ExclusiveLockHandle } from "./adapters/tabLock.ts";
import { getThemeOption, THEME_OPTIONS, ThemeController, type ThemePreference } from "./adapters/theme.ts";
import { detectDeviceLocale, I18nController, type LocalePreference } from "./i18n/messages.ts";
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
import type { TagSummary } from "./worker/vaultRuntime.ts";
import { createTagPicker, entryCount, removableChip, renderTagManager, tagNames, toggleChip,
  type TagAccess, type TagManagerHandle, type TagReply } from "./ui/tags.ts";

import {
  createUpdateWatcher,
  installUpdate,
  isUpdateCandidateValid,
  runningVersion,
  type ReadyUpdate,
} from "./adapters/appUpdate.ts";
import { renderAboutPanel } from "./ui/aboutPanel.ts";
import "./ui/aboutPanel.css";
import "./ui/backupPanels.css";
import {
  renderMsecureImportPanel,
  type MsecureImportPanelHandle,
} from "./ui/msecureImportPanel.ts";
import "./ui/msecureImportPanel.css";

getAppInstallController();
const updateWatcher = createUpdateWatcher();

const rootEl = document.getElementById("app")!;
function createVaultWorker(): Worker {
  return new Worker(new URL("./worker/vaultWorker.ts", import.meta.url), { type: "module" });
}
let worker = createVaultWorker();

// Per-device offline localization & single-file CSS theme switching (active BEFORE unlock!)
const i18n = new I18nController();
const themeCtrl = new ThemeController();
if (typeof window !== "undefined" && typeof window.matchMedia === "function") {
  window.matchMedia("(prefers-color-scheme: dark)").addEventListener("change", () => {
    themeCtrl.apply();
    renderSettingsChoices();
    renderNavigation();
  });
}

const profileGuard = new SingleAccountProfileGuard();
const cameraGuard = new CameraSafetyGuard();
let closeCardCamera: (() => void) | null = null;
window.addEventListener("pagehide", () => closeCardCamera?.());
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
let restarting = false;
let allowTestBootstrap = false;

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
  if (authInFlight || restarting) return false;
  authInFlight = true;
  syncControlVisibility();
  if (lockHandle?.acquired) return true;
  const handle = await tryAcquireExclusiveUnlockLock().catch(() => null);
  if (!handle?.acquired) {
    authInFlight = false;
    syncControlVisibility();
    bannerEl.textContent = i18n.t(!handle || handle.unavailable ? "tabLockUnavailable" : "tabLockBlocked");
    return false;
  }
  lockHandle = handle;
  return true;
}
let latestBanks: readonly vault_domain_IndexedBank[] = [];
let latestTags: readonly TagSummary[] = [];
const selectedTags = new Set<string>();
let activeTagManager: TagManagerHandle | null = null;
type Snapshot = Extract<WorkerMessage, { type: "state" }>;
let latestDraftStatuses: NonNullable<Snapshot["draftStatuses"]> = [];
let latestBackupMeta: BackupReminderMeta = { ...DEFAULT_BACKUP_META };
let totalEntries = 0;
let selectedExportId: number | null = null;
let downloadedExportId: number | null = null;
let latestLockPolicy: vault_domain_LockTimerPolicy = {
  idleTimeoutMs: 300_000,
  backgroundTimeoutMs: 60_000,
};
let activeDetailHandle: DetailViewHandle | null = null;
type EntryDetail = Extract<WorkerMessage, { type: "entry_detail" }>;
let detailRefresh: { id: number; generation: number; accept: (detail: EntryDetail) => void } | null = null;
let favoriteChanged = false;
let activeEditorHandle: EntryEditorHandle | null = null;
let activeBackupHandle: BackupPanelHandle | null = null;
let activeMsecureHandle: MsecureImportPanelHandle | null = null;
let activeMsecureRequest: number | null = null;
let backupPanelRevision = 0;
let showingBankManager = false;
let showingSettings = false;
let showingDeviceAuthPanel = false;
clearLegacyTrialStorage();
let pendingNewEntryType: vault_domain_EntryType | null = null;
let timerRequest: number | null = null;
let diagnosticsRequest: number | null = null;
let activeAbout: ReturnType<typeof renderAboutPanel> | null = null;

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
  i18n,
  onGenerate: (options) => send({ type: "generate_password", options }),
  onUse: (password) => activeEditorHandle?.applyGeneratedPassword(password),
  onClearPreview: () => { if (workerInitialized) send({ type: "clear_password_preview" }); },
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
  if (!signOutDialog.open || !isUnlocked) return;
  signOutDialog.close();
  signOutBtn.disabled = true;
  bannerEl.textContent = i18n.t("signingOut");
  send({ type: "sign_out", confirmDiscard: true });
});
signOutActions.append(signOutCancelBtn, signOutDiscardBtn);
signOutDialog.append(signOutTitle, signOutBody, signOutActions);
document.body.append(signOutDialog);

// Header card with instant offline EN/RU & Light/Dark/System selectors (available BEFORE unlock!)
const header = el("header", { className: "shell-header" });
const headerTop = el("div", { className: "shell-bar" });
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

const preferenceWarning = el("p", { className: "preference-warning" });
preferenceWarning.setAttribute("role", "status");
prefBar.append(langField, themeField, preferenceWarning);
function renderPreferenceWarning(): void {
  preferenceWarning.hidden = i18n.isPersisted() && themeCtrl.isPersisted();
  preferenceWarning.textContent = preferenceWarning.hidden ? "" : i18n.getLocale() === "ru"
    ? "Настройки действуют сейчас, но браузер не смог их сохранить."
    : "These settings apply now, but the browser could not save them.";
}
const statusLine = el("p", { className: "status-message" });
const bannerEl = el("div", { className: "operation-feedback" });
const copyToast = el("div", { className: "copy-toast" });
copyToast.setAttribute("role", "status");
copyToast.setAttribute("aria-live", "polite");
copyToast.setAttribute("aria-atomic", "true");
const enrollment = enrollmentFeedback(i18n, bannerEl);
bannerEl.setAttribute("role", "status");
header.append(headerTop, statusLine);
const languageBadge = el("span", { className: "language-badge" });
languageBadge.setAttribute("aria-hidden", "true");
langField.append(languageBadge);
themeField.dataset.icon = "moon";

// Connection / Lock bar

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

const bootstrapBtn = el("button", { className: "primary", text: i18n.t("bootstrapBtn") });
const unlockBtn = el("button", { text: i18n.t("unlockBtn") });
const unlockDeviceAuthBtn = el("button", { text: i18n.t("unlockDeviceAuthBtn") });
unlockDeviceAuthBtn.hidden = true;
const lockBtn = el("button", { text: i18n.t("lockBtn") });

const syncBtn = el("button", { text: i18n.t("syncNow") });
const banksBtn = el("button", { text: i18n.t("banksBtn") });
const tagsBtn = el("button");
const backupBtn = el("button", { text: i18n.t("backupBtn") });
const importMsecureBtn = el("button", { className: "import-msecure" });
const deviceAuthBtn = el("button", { text: i18n.t("deviceAuthBtn") });
const settingsBtn = el("button", { text: i18n.t("timersBtn") });
const diagBtn = el("button", { text: i18n.t("diagnosticsBtn") });
const signOutBtn = el("button", { className: "danger", text: i18n.t("signOutBtn") });

const authUserInput = el("input");
const authInviteInput = el("input");
const onlineSignInBtn = el("button", { text: i18n.t("onlineSignInBtn") });
const registerInviteBtn = el("button", { text: i18n.t("registerInviteBtn") });
authUserInput.name = "username";
authInviteInput.name = "invite";
passInput.name = "master";
const auth = createAuthScreens({ i18n, preview: previewInvitation, passInput, authUserInput, authInviteInput, bootstrapBtn,
  unlockBtn, unlockDeviceAuthBtn, onlineSignInBtn, registerInviteBtn });
auth.element.addEventListener("click", (event) => {
  if ((event.target as Element).closest(".auth-back, .auth-choices")) bannerEl.replaceChildren();
});

onlineSignInBtn.addEventListener("click", async () => {
  if (authInFlight) return;
  bannerEl.textContent = "";
  const username = authUserInput.value.trim();
  if (!username || !passInput.value) {
    bannerEl.textContent = i18n.t("err_invalid_login_body");
    return;
  }
  const existing = profileGuard.getActiveProfile();
  if (profileGuard.readBlocked) return syncControlVisibility();
  if (existing && existing.username !== username.toLowerCase()) {
    bannerEl.textContent = i18n.t("singleAccountBlocked");
    return;
  }
  if (!(await acquireTabLockForAction())) return;
  send({
    type: "online_sign_in",
    apiBaseUrl,
    username,
    password: passInput.value,
    deviceLabel: deviceLabel(navigator.userAgent),
    clientWasmUrl,
    kdfWasmUrl,
    // B1: no admitted profile => first load on this device; worker withholds state until fully synced.
    ...(existing ? { existingAccountId: existing.accountId } : {}),
  });
});

registerInviteBtn.addEventListener("click", async () => {
  if (!auth.canRegister()) return;
  bannerEl.textContent = "";
  const inviteToken = invitationCode(authInviteInput.value, location.href);
  const username = authUserInput.value.trim();
  if (!inviteToken || !username || !passInput.value) {
    bannerEl.textContent = i18n.t("err_invalid_register_body");
    return;
  }
  if (profileGuard.getActiveProfile()) {
    bannerEl.textContent = i18n.t("singleAccountBlocked");
    return;
  }
  if (profileGuard.readBlocked) return syncControlVisibility();
  if (!(await acquireTabLockForAction())) return;
  send({
    type: "register_with_invite",
    apiBaseUrl,
    inviteToken,
    username,
    password: passInput.value,
    deviceLabel: deviceLabel(navigator.userAgent),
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

// B26 Unobtrusive app update notices (vault home + locked screen)
const updateBanner = el("div", { className: "update-banner" });
updateBanner.setAttribute("role", "status");
updateBanner.hidden = true;
const lockedUpdateBanner = el("div", { className: "update-banner locked-update-banner" });
lockedUpdateBanner.setAttribute("role", "status");
lockedUpdateBanner.hidden = true;
let readyUpdate: ReadyUpdate | null = null;
let dismissedUpdateBuild: string | null = null;
let renderedHomeUpdateKey = "";
let renderedLockedUpdateKey = "";

const home = el("section", { className: "vault-home" });
const profileBtn = el("button");
const backBtn = el("button");
const profilePage = el("section", { className: "profile-page" });
const profileMenu = el("nav", { className: "profile-menu" });
const accountBtn = el("button");
const syncPageBtn = el("button");
const preferencesBtn = el("button");
const syncNotice = el("button", { className: "sync-notice" });
const syncDetails = el("p");
const prefsNote = el("p", { className: "muted" });
const aboutBtn = el("button", { className: "about-app" });
const syncUpdateBtn = el("button");
const syncHint = el("p", { className: "muted" });
syncDetails.className = "sync-details";
syncDetails.setAttribute("role", "status");
const username = el("strong");
const roleLabel = el("p", { className: "muted" });
const devicesBtn = el("button");
const familyBtn = el("button");
const passwordBtn = el("button");
const inviteBtn = el("button", { className: "text-action" });
const checkAccessBtn = el("button");
checkAccessBtn.hidden = true;
checkAccessBtn.onclick = () => { if (isOnline && workerInitialized) send({ type: "sync_now" }); };
header.append(checkAccessBtn);
const searchCard = el("section", { className: "search-tools" });
const searchLine = el("div", { className: "search-line" });
searchLine.dataset.icon = "glass";
const filterButton = el("button", { className: "filter-button icon-only" });
filterButton.dataset.icon = "sliders";
const filterSheet = document.createElement("dialog");
filterSheet.className = "modal-dialog filter-sheet";
document.body.append(filterSheet);
const filterTitle = el("h2");
filterTitle.id = "filter-sheet-title";
filterTitle.tabIndex = -1;
filterSheet.setAttribute("aria-labelledby", filterTitle.id);
const filterBody = el("div", { className: "filter-body" });
const filterShow = el("button", { className: "primary filter-show" });
filterShow.onclick = () => filterSheet.close();
const emptyIntro = el("div", { className: "empty-intro" });
const safeArt = el("div", { className: "safe-art" });
safeArt.ariaHidden = "true";
const emptyHint = el("p", { className: "muted" });
const settingsChoices = el("div", { className: "setting-choices" });
const tr = (en: string, ru: string) => i18n.getLocale() === "ru" ? ru : en;
function menuItem(btn: HTMLButtonElement, icon: string, title: string, hint: string) {
  btn.dataset.icon = icon;
  const text = el("span", { className: "menu-copy" });
  text.append(el("strong", { text: title }), el("small", { text: hint }));
  btn.replaceChildren(text);
}
// Tags may be created, renamed or removed while the sheet is open.
function renderFilterChoices() {
  const chips = el("div", { className: "tag-choices" });
  for (const tag of latestTags) {
    const chip = toggleChip(tag.name, selectedTags.has(tag.tagId));
    chip.onclick = () => {
      if (!selectedTags.delete(tag.tagId)) selectedTags.add(tag.tagId);
      applyFilter();
    };
    chips.append(chip);
  }
  const types = el("div", { className: "type-options" });
  for (const opt of Array.from(typeSelect.options)) {
    const row = el("button", { text: opt.textContent ?? "" });
    row.dataset.icon = opt.value || "SimpleNote";
    row.setAttribute("aria-pressed", String(typeSelect.value === opt.value));
    row.onclick = () => { typeSelect.value = opt.value; applyFilter(); };
    types.append(row);
  }
  filterBody.replaceChildren(
    ...(latestTags.length ? [el("p", { className: "filter-heading", text: tr("Tags", "Метки") }), chips] : []),
    el("p", { className: "filter-heading", text: tr("Entry type", "Тип записи") }), types);
}
function applyFilter() {
  // Rebuilding the choices drops the pressed button; give the focus back to its replacement.
  const at = Array.from(filterBody.querySelectorAll("button")).indexOf(document.activeElement as HTMLButtonElement);
  renderFilterChoices();
  if (at >= 0) filterBody.querySelectorAll("button")[at]?.focus({ preventScroll: true });
  renderHome();
  sendSearch();
}
function showFilter() {
  const close = el("button", { className: "icon-only" });
  close.dataset.icon = "xmark";
  close.ariaLabel = i18n.t("closeBtn");
  close.onclick = () => filterSheet.close();
  filterTitle.textContent = tr("Filter", "Фильтр");
  const bar = el("div", { className: "row space-between" });
  bar.append(filterTitle, close);
  renderFilterChoices();
  filterSheet.replaceChildren(bar, filterBody, filterShow);
  filterButton.setAttribute("aria-expanded", "true");
  filterSheet.showModal();
  filterTitle.focus({ preventScroll: true });
}
filterButton.onclick = showFilter;
const searchInput = el("input", { type: "search" });
const filterRow = el("div", { className: "filter-chips" });
const typeSelect = document.createElement("select");
typeSelect.className = "type-filter";
const tabs = el("div", { className: "vault-tabs" });
const tabButtons = { all: el("button"), favorites: el("button"), recent: el("button") };
let currentTab: VaultTab = "all";
let items: readonly vault_domain_EntryListItem[] = [];
let recent: readonly vault_domain_EntryListItem[] = [];
let loaded = false;
let savedScroll = 0;
const draftsBtn = el("button", { className: "text-action" });
const draftsCard = el("section", { className: "profile-page" });
const newEntryBtn = el("button", { className: "primary" });
const picker = document.createElement("dialog");
picker.className = "modal-dialog type-picker";
document.body.append(picker);
const restoreBtn = el("button", { className: "text-action" });
const emptyMessage = el("p", { className: "vault-empty" });
const expandBtn = el("button", { className: "text-action" });
const actions = el("div", { className: "sticky-actions" });
newEntryBtn.dataset.icon = "plus";
actions.append(draftsBtn, newEntryBtn, restoreBtn, inviteBtn);
typeSelect.hidden = true;
searchLine.append(searchInput, filterButton);
searchCard.append(searchLine, typeSelect, tabs, filterRow);
for (const tab of Object.keys(tabButtons) as VaultTab[]) {
  const btn = tabButtons[tab];
  btn.dataset.tab = tab;
  btn.addEventListener("click", () => { currentTab = tab; renderHome(); });
  tabs.append(btn);
}
expandBtn.addEventListener("click", () => {
  currentTab = "all";
  typeSelect.value = "";
  selectedTags.clear();
  renderHome();
  sendSearch();
});
const entryList = el("ul", { className: "list" });
const workspaceSlot = el("div", { className: "workspace" });
home.append(emptyIntro, searchCard, syncNotice, updateBanner, reminderBanner, safeArt, emptyMessage, emptyHint, expandBtn, entryList, actions);
vaultShell.append(a17Banner, home, profilePage, draftsCard, workspaceSlot);
headerTop.append(profileBtn, backBtn, h1, lockBtn);
header.append(prefBar);
rootEl.append(header, bannerEl, lockedUpdateBanner, auth.element, vaultShell, copyToast);
type Page = "vault" | "profile" | "account" | "languageTheme" | "syncTitle" | "drafts";
let page: Page = "vault";
let pendingCount = 0;
let syncBusy = false;
let slowSync = false;
let slowSyncTimer: number | undefined;
let updateRequired = false;
let syncFailed = false;
let lastSync: string | null = null;

type PasswordReply = Extract<WorkerMessage, { type: "password_result" }>;
let activeAccess: AccessPanel | null = null;
let accessRoute: "devices" | "family" | "password" | null = null;
let accessRevision = 0;
let pendingAccess: { id: number; resolve: (value: AccessResult) => void } | null = null;
let pendingPassword: { id: number; resolve: (value: {ok: boolean; code?: string; quickUnlockDisabled?: boolean}) => void } | null = null;
let adminRole: boolean | undefined;

function closeAccess(): void {
  accessRevision++;
  activeAccess?.dispose();
  activeAccess = null;
  accessRoute = null;
  pendingAccess?.resolve({ ok: false, code: "blocked" });
  pendingAccess = null;
  pendingPassword?.resolve({ ok: false, code: "blocked" });
  pendingPassword = null;
}

function openAccess(route: NonNullable<typeof accessRoute>, startInvite = false): void {
  const profile = profileGuard.getActiveProfile();
  if (!profile || !isUnlocked || currentMode !== "Unlocked" || (route === "family" && !adminRole)) return;
  clearWorkspace();
  const revision = accessRevision;
  const epoch = currentSessionEpoch;
  const current = () => revision === accessRevision && isUnlocked && currentSessionEpoch === epoch && currentMode === "Unlocked";
  const onClose = () => { if (current()) clearWorkspace(); };
  const common = { locale: i18n.getLocale(), online: isOnline, onClose };
  accessRoute = route;
  if (route === "password") {
    activeAccess = renderPasswordPanel({
      ...common,
      onVault: () => { if (current()) { clearWorkspace(); navigate("vault"); } },
      onChange: (currentPassword, newPassword, confirmPassword) => new Promise(resolve => {
        if (!current() || !isOnline || pendingPassword) return resolve({ ok: false, code: isOnline ? "blocked" : "offline" });
        const requestId = ++nextRequest;
        pendingPassword = { id: requestId, resolve };
        send({ type: "change_password", requestId, currentPassword, newPassword, confirmPassword });
      }),
    });
  } else {
    const call: AccessCall = request => new Promise(resolve => {
      if (!current() || !isOnline || pendingAccess) return resolve({ ok: false, code: isOnline ? "blocked" : "offline" });
      const requestId = ++nextRequest;
      pendingAccess = { id: requestId, resolve };
      send({ type: "access", requestId, epoch, request });
    });
    const render = route === "family" ? renderFamilyPanel : renderDevicesPanel;
    activeAccess = render({ ...common, startInvite, accountId: profile.accountId, call,
      onLinkCopied: () => { if (current()) showToast(tr("Link copied", "Ссылка скопирована")); },
      onToast: (message) => { if (current()) showToast(message); },
      onAccount: () => { if (current()) { clearWorkspace(); navigate("account"); } } });
  }
  workspaceSlot.replaceChildren(activeAccess.element);
}

function receivePasswordChange(msg: PasswordReply): void {
  // Persist the confirmed version even if the user closed the panel in the meantime.
  const update = msg.profile;
  if (msg.ok && update) {
    try {
      const p = profileGuard.getActiveProfile();
      if (p && p.accountId === update.accountId && p.deviceAuthId === update.deviceAuthId &&
          update.passwordVersion > (p.passwordVersion ?? 0)) profileGuard.admitAccount({ ...p, ...update });
    } catch {
      // The authoritative wrapper is also stored with the encrypted account in IndexedDB.
      bannerEl.textContent = i18n.t("err_profile_write_failed");
    }
  }
  if (!pendingPassword || pendingPassword.id !== msg.requestId) return;
  const { resolve } = pendingPassword;
  pendingPassword = null;
  resolve({ ok: msg.ok, code: msg.code, quickUnlockDisabled: msg.quickUnlockDisabled });
}

function updateAccountActions(): void {
  familyBtn.hidden = !adminRole || currentMode !== "Unlocked";
  devicesBtn.disabled = passwordBtn.disabled = currentMode !== "Unlocked";
  roleLabel.hidden = adminRole === undefined;
  roleLabel.textContent = adminRole === undefined ? "" : i18n.t(adminRole ? "adminRole" : "memberRole");
}

function renderHome(): void {
  const rows = selectRows(currentTab, items, recent);
  const narrowed = !!typeSelect.value || selectedTags.size > 0;
  const filtered = !!searchInput.value || narrowed;
  const empty = loaded && !filtered && currentTab === "all" && items.length === 0;
  for (const key of Object.keys(tabButtons) as VaultTab[]) {
    tabButtons[key].setAttribute("aria-pressed", String(currentTab === key));
  }
  searchCard.hidden = !loaded || (empty && !latestDraftStatuses.length);
  const first = empty && latestDraftStatuses.length === 0;
  home.dataset.empty = String(first);
  safeArt.hidden = emptyHint.hidden = emptyIntro.hidden = !first;
  emptyIntro.textContent = tr("My vault", "Моё хранилище");
  emptyHint.textContent = isOnline ? tr("Save your first password, card or note. Only you can see your entries.", "Сохраните первый пароль, карту или заметку. Записи видны только вам.")
    : tr("Add entries offline. They will sync when you reconnect.", "Добавляйте записи без интернета. Когда сеть появится, они синхронизируются.");
  filterButton.ariaLabel = tr("Filter", "Фильтр");
  filterButton.setAttribute("aria-haspopup", "dialog");
  filterButton.dataset.active = String(narrowed);
  filterRow.hidden = !narrowed;
  const chipFor = (name: string, clear: () => void) => {
    const chip = removableChip(name, tr("Remove filter: ", "Снять фильтр: ") + name);
    chip.onclick = () => { clear(); renderHome(); sendSearch(); };
    return chip;
  };
  filterRow.replaceChildren(
    ...(typeSelect.value ? [chipFor(typeSelect.selectedOptions[0]?.textContent ?? "", () => { typeSelect.value = ""; })] : []),
    ...latestTags.filter(t => selectedTags.has(t.tagId)).map(t => chipFor(t.name, () => selectedTags.delete(t.tagId))));
  filterShow.textContent = rows.length ? tr("Show ", "Показать ") + entryCount(rows.length, i18n)
    : i18n.t("noMatches");
  draftsBtn.hidden = !latestDraftStatuses.length;
  actions.dataset.drafts = String(!draftsBtn.hidden);
  newEntryBtn.textContent = !draftsBtn.hidden ? tr("Add entry", "Добавить") : i18n.t("addEntry");
  draftsBtn.textContent = i18n.t("draftsHeading", { count: latestDraftStatuses.length });
  restoreBtn.hidden = !empty || currentMode !== "Unlocked" || latestBackupMeta.loadingRestoreCount != null;
  inviteBtn.hidden = !empty || !adminRole || currentMode !== "Unlocked";
  inviteBtn.disabled = !isOnline;
  menuItem(inviteBtn, "addUser", i18n.t("inviteMember"), isOnline ? tr("They will have their own vault.", "У него будет своё хранилище.") : tr("Connect to invite someone.", "Для приглашения нужен интернет."));
  newEntryBtn.hidden = !loaded || currentMode !== "Unlocked" || latestBackupMeta.loadingRestoreCount != null;
  emptyMessage.hidden = rows.length > 0;
  emptyMessage.textContent = i18n.t(!loaded ? "vaultLoading" : empty ? "emptyVault" : filtered ? "noMatches"
    : currentTab === "recent" ? "noRecent" : "noFavorites");
  expandBtn.hidden = !loaded || rows.length > 0 || !searchInput.value || (currentTab === "all" && !narrowed);
  renderEntryListRows(entryList, rows);
}

function renderUpdateNotices(): void {
  if (readyUpdate && !isUpdateCandidateValid(readyUpdate)) readyUpdate = null;
  const available = Boolean(readyUpdate && isOnline);
  const showPrompt = available && readyUpdate!.build !== dismissedUpdateBuild;
  profileBtn.dataset.attention = String(isUnlocked && available);

  const showHome = isUnlocked && showPrompt && !updateRequired && currentMode !== "RestoreReadOnly";
  updateBanner.hidden = !showHome;
  const homeKey = showHome ? `${i18n.getLocale()}:${readyUpdate!.build}` : "";
  if (homeKey !== renderedHomeUpdateKey) {
    renderedHomeUpdateKey = homeKey;
    if (showHome) {
      const openBtn = el("button", { className: "text-action update-open", text: tr("Update", "Обновить") });
      openBtn.type = "button";
      openBtn.onclick = openAboutPanel;
      const dismissBtn = el("button", { className: "text-action update-dismiss", text: tr("Later", "Позже") });
      dismissBtn.type = "button";
      dismissBtn.onclick = () => {
        if (readyUpdate) dismissedUpdateBuild = readyUpdate.build;
        renderUpdateNotices();
      };
      const row = el("div", { className: "row" });
      row.append(openBtn, dismissBtn);
      updateBanner.replaceChildren(
        el("span", { text: tr("App update available", "Доступно обновление приложения") }),
        row,
      );
    } else {
      updateBanner.replaceChildren();
    }
  }

  const showLocked = !isUnlocked && currentMode === "Locked" && !authInFlight && !restarting &&
    !initializingProfile && !profileGuard.readBlocked && showPrompt;
  lockedUpdateBanner.hidden = !showLocked;
  const lockedKey = showLocked ? `${i18n.getLocale()}:${readyUpdate!.build}` : "";
  if (lockedKey !== renderedLockedUpdateKey) {
    renderedLockedUpdateKey = lockedKey;
    if (showLocked) {
      const applyBtn = el("button", { className: "text-action locked-update-apply", text: tr("Update", "Обновить") });
      applyBtn.type = "button";
      applyBtn.onclick = () => void applyLockedUpdate();
      const dismissBtn = el("button", { className: "text-action locked-update-dismiss", text: tr("Later", "Позже") });
      dismissBtn.type = "button";
      dismissBtn.onclick = () => {
        if (readyUpdate) dismissedUpdateBuild = readyUpdate.build;
        renderUpdateNotices();
      };
      const row = el("div", { className: "row" });
      row.append(applyBtn, dismissBtn);
      lockedUpdateBanner.replaceChildren(
        el("span", { text: tr("App update available", "Доступно обновление приложения") }),
        row,
      );
    } else {
      lockedUpdateBanner.replaceChildren();
    }
  }
}

function renderNavigation(): void {
  const panel = workspaceSlot.childElementCount > 0;
  rootEl.dataset.screen = !isUnlocked ? "access" : panel ? "panel" : page;
  if (isUnlocked) delete h1.dataset.icon;
  else h1.dataset.icon = "key";
  home.hidden = panel || page !== "vault";
  profilePage.hidden = panel || page === "vault" || page === "drafts";
  draftsCard.hidden = panel || page !== "drafts";
  h1.hidden = isUnlocked && panel;
  profileBtn.hidden = !isUnlocked || home.hidden;
  backBtn.hidden = !isUnlocked || panel || page === "vault";
  lockBtn.hidden = !isUnlocked;
  h1.textContent = !isUnlocked ? "PwdMngr" : panel ? "" : page === "drafts" ? tr("Drafts", "Черновики") : i18n.t(page);
  prefBar.hidden = isUnlocked && (page !== "languageTheme" || panel);
  if (!isUnlocked && prefBar.parentElement !== header) header.append(prefBar);
  renderUpdateNotices();
  if (!isUnlocked) return;
  const sub = !panel && page !== "vault";
  if (sub) {
    backBtn.replaceChildren(document.createTextNode(i18n.t(page === "drafts" || page === "profile" ? "vault" : "profile")));
    backBtn.dataset.icon = "back";
  }
  if (page === "profile" && !panel) {
    const user = profileGuard.getActiveProfile()?.username ?? "";
    menuItem(accountBtn, "person", i18n.t("account"), [user, roleLabel.textContent].filter(Boolean).join(" · "));
    menuItem(backupBtn, "SimpleNote", i18n.t("backupBtn"), tr("Create and restore", "Создание и восстановление"));
    menuItem(importMsecureBtn, "key", tr("Import from mSecure", "Импорт из mSecure"), tr("Local CSV import", "Локальный импорт CSV"));
    menuItem(banksBtn, "PaymentCard", i18n.t("banksBtn"), tr("Personal list", "Личный справочник"));
    menuItem(tagsBtn, "tag", tr("My tags", "Мои метки"), tr("Rename and delete", "Переименование и удаление"));
    menuItem(settingsBtn, "lock", i18n.t("timersBtn"), tr("Timers and unlock", "Таймеры и разблокировка"));
    menuItem(devicesBtn, "key", i18n.t("devices"), tr("Signed-in devices", "Подключения к аккаунту"));
    menuItem(familyBtn, "family", i18n.t("family"), tr("Members and invitations", "Участники и приглашения"));
    menuItem(preferencesBtn, "clock", i18n.t("languageTheme"), `${i18n.getLocale() === "ru" ? "Русский" : "English"} · ${i18n.t(themeCtrl.getPreference() === "system" ? (themeCtrl.getResolvedTheme() === "dark" ? "themeDark" : "themeLight") : getThemeOption(themeCtrl.getPreference()).labelKey)}`);
    const updateAvailable = Boolean(readyUpdate && isOnline && isUpdateCandidateValid(readyUpdate));
    menuItem(aboutBtn, "info", i18n.t("about"), updateAvailable ? tr("Update available", "Доступно обновление") : tr("Version and updates", "Версия и обновления"));
    aboutBtn.dataset.attention = String(updateAvailable);
  }
  const loadingRestore = latestBackupMeta.loadingRestoreCount != null;
  const loadNotice = i18n.getLocale() === "ru"
    ? "Сервер подтвердил замену. Повторите синхронизацию, чтобы загрузить записи."
    : "The server confirmed the replacement. Sync again to finish loading your records.";
  const notices = [!isOnline ? i18n.t("offline") : "", loadingRestore ? loadNotice : "", updateRequired ? i18n.t("updateRequired")
    : syncFailed && !loadingRestore ? i18n.t("syncProblem") : "", pendingCount ? i18n.t("syncWaiting", { count: pendingCount }) : ""].filter(Boolean);
  syncNotice.hidden = (!notices.length && !slowSync) || currentMode === "RestoreReadOnly";
  syncNotice.textContent = notices.join(" · ") || (slowSync ? i18n.t("syncBusy") : "");
  syncNotice.dataset.pending = String(isOnline && !syncFailed && !updateRequired);
  syncBtn.disabled = !isOnline || syncBusy || updateRequired || currentMode !== "Unlocked";
  syncBtn.textContent = i18n.t(syncBusy ? "syncBusy" : "syncNow");
  const last = lastSync ? new Date(lastSync).toLocaleString(i18n.getLocale()) : "—";
  menuItem(syncPageBtn, "sync", i18n.t("syncTitle"), notices.join(" · ") || (lastSync ? i18n.t("lastSuccess", { time: last }) : tr("Not yet synced", "Синхронизации ещё не было")));
  syncPageBtn.dataset.attention = String(notices.length > 0);
  const ru = i18n.getLocale() === "ru";
  const readOnly = currentMode === "RestoreReadOnly";
  const summary = readOnly ? i18n.t("restoreReadOnlyNotice")
    : notices.join(" · ") || (syncBusy ? i18n.t("syncBusy")
      : lastSync ? (ru ? "Изменения отправлены и получены" : "Changes sent and received")
      : (ru ? "Синхронизация ещё не завершалась" : "No completed sync yet"));
  syncDetails.replaceChildren(el("strong", { text: summary }),
    el("span", { className: "muted", text: i18n.t("lastSuccess", { time: last }) }));
  syncHint.textContent = ru
    ? "После сохранения отправляем изменения. Проверяем обновления при разблокировке, возврате и подключении к сети, затем каждую минуту, пока хранилище открыто. Черновики остаются здесь."
    : "Saved changes are sent automatically. We check on unlock, return and reconnect, then every minute while unlocked. Drafts stay on this device.";
  syncUpdateBtn.hidden = !updateRequired || readOnly;
  syncBtn.hidden = updateRequired || readOnly;
}

function navigate(next: Page): void {
  if (!isUnlocked || workspaceSlot.childElementCount) return;
  diagnosticsRequest = null;
  if (page === "vault") savedScroll = window.scrollY;
  page = next;
  bannerEl.replaceChildren();
  profilePage.replaceChildren();
  if (page === "profile") {
    profileMenu.replaceChildren(accountBtn, syncPageBtn, backupBtn, importMsecureBtn, banksBtn, tagsBtn, settingsBtn, devicesBtn, familyBtn, preferencesBtn, aboutBtn);
    updateAccountActions();
    profilePage.append(profileMenu);
  } else if (page === "account") {
    username.textContent = profileGuard.getActiveProfile()?.username ?? "";
    const identity = el("section", { className: "account-identity" });
    identity.append(el("span", { className: "muted", text: i18n.t("loginName") }), username, roleLabel,
      el("p", { className: "muted", text: i18n.t("immutableName") }));
    updateAccountActions();
    profilePage.append(identity, passwordBtn, signOutBtn);
  } else if (page === "languageTheme") {
    profilePage.append(prefBar, settingsChoices, prefsNote);
    renderSettingsChoices();
  }
  else if (page === "syncTitle") profilePage.append(syncDetails, syncBtn, syncUpdateBtn, syncHint, diagBtn);
  renderNavigation();
  window.scrollTo(0, next === "vault" ? savedScroll : 0);
}
profileBtn.onclick = () => navigate("profile");
accountBtn.onclick = () => navigate("account");
passwordBtn.onclick = () => openAccess("password");
devicesBtn.onclick = () => openAccess("devices");
familyBtn.onclick = () => openAccess("family");
inviteBtn.onclick = () => openAccess("family", true);
syncPageBtn.onclick = syncNotice.onclick = () => navigate("syncTitle");
preferencesBtn.onclick = () => navigate("languageTheme");
async function applyLockedUpdate(): Promise<void> {
  if (
    restarting || authInFlight || isUnlocked || currentMode !== "Locked" ||
    !isOnline || !readyUpdate || !isUpdateCandidateValid(readyUpdate) ||
    typeof navigator === "undefined" || !navigator.serviceWorker
  ) {
    return;
  }
  const candidate = readyUpdate;
  automaticEpoch = null;
  cancelDeviceUnlock();
  bannerEl.replaceChildren();
  restarting = true;
  syncControlVisibility();
  const ok = await installUpdate(
    candidate,
    navigator.serviceWorker,
    async () => !isUnlocked && currentMode === "Locked" && !authInFlight,
  );
  if (ok) {
    window.location.reload();
    return;
  }
  restarting = false;
  updateWatcher.reportResult({ state: "failed" });
  void updateWatcher.checkNow({ force: false });
  syncControlVisibility();
  bannerEl.textContent = i18n.getLocale() === "ru"
    ? "Не удалось завершить обновление. Повторите попытку."
    : "Could not finish the update. Try again.";
}

function openAboutPanel(): void {
  if (!isUnlocked || workspaceSlot.childElementCount) return;
  clearWorkspace();
  const panel = renderAboutPanel({
    locale: i18n.getLocale(),
    online: isOnline,
    initialReady: readyUpdate,
    onUpdateChecked: (checked) => updateWatcher.reportResult(checked),
    onDefer: (build) => {
      dismissedUpdateBuild = build;
      renderUpdateNotices();
    },
    onClose: () => { if (activeAbout === panel) clearWorkspace(); },
    onRestartFailed: () => {
      if (!restarting) return;
      restarting = false;
      syncControlVisibility();
      bannerEl.textContent = i18n.getLocale() === "ru"
        ? "Не удалось завершить обновление. Хранилище заблокировано."
        : "Could not finish the update. The vault is locked.";
    },
    beforeRestart: async () => {
      if (panel !== activeAbout || !isUnlocked || !workerInitialized || currentMode !== "Unlocked") return false;
      // Detach the initiating panel before the normal lock cleanup disposes UI.
      // Never let an update restart an editor or an unconfirmed replacement.
      restarting = true;
      activeAbout = null;
      workspaceSlot.inert = true;
      privacyCurtain.hidden = false;
      const owner = worker;
      const id = ++nextRequest;
      return new Promise<boolean>(resolve => {
        const finish = (ok: boolean) => {
          clearTimeout(timeout);
          owner.removeEventListener("message", handle);
          if (!ok) {
            restarting = false;
            panel.dispose();
            if (owner === worker && isUnlocked) {
              clearWorkspace();
              privacyCurtain.hidden = false;
              send({ type: "lock" });
            }
            syncControlVisibility();
            bannerEl.textContent = i18n.getLocale() === "ru"
              ? "Не удалось подтвердить блокировку. Перезапуск отменён."
              : "Could not confirm locking. Restart cancelled.";
          }
          resolve(ok);
        };
        const handle = ({ data }: MessageEvent<WorkerMessage>) => {
          if (data.type === "restart_locked" && data.requestId === id) {
            finish(data.ok && owner === worker && !isUnlocked && currentMode === "Locked");
          }
        };
        const timeout = window.setTimeout(() => finish(false), 15_000);
        owner.addEventListener("message", handle);
        send({ type: "lock", requestId: id });
      });
    },
  });
  activeAbout = panel;
  workspaceSlot.replaceChildren(panel.element);
}
aboutBtn.onclick = syncUpdateBtn.onclick = openAboutPanel;
updateWatcher.subscribe((candidate) => {
  readyUpdate = candidate;
  if (candidate && dismissedUpdateBuild && dismissedUpdateBuild !== candidate.build) {
    dismissedUpdateBuild = null;
  }
  activeAbout?.setReadyUpdate(candidate);
  renderNavigation();
});
draftsBtn.onclick = () => navigate("drafts");
restoreBtn.onclick = () => openBackupPanel();
backBtn.onclick = () => navigate(page === "profile" || page === "drafts" ? "vault" : "profile");
new MutationObserver(() => {
  if (!home.hidden && workspaceSlot.childElementCount) savedScroll = window.scrollY;
  renderNavigation();
  window.scrollTo(0, home.hidden ? 0 : savedScroll);
}).observe(workspaceSlot, { childList: true });

function setHeaderIcon(button: HTMLButtonElement, label: string, pathData: string): void {
  const ns = "http://www.w3.org/2000/svg";
  const icon = document.createElementNS(ns, "svg");
  icon.setAttribute("viewBox", "0 0 24 24");
  icon.setAttribute("aria-hidden", "true");
  const path = document.createElementNS(ns, "path");
  path.setAttribute("d", pathData);
  icon.append(path);
  button.title = label;
  button.ariaLabel = label;
  button.replaceChildren(icon);
}

function renderSettingsChoices(): void {
  if (page !== "languageTheme") return;
  settingsChoices.replaceChildren();
  for (const [select, title] of [[langSelect, langLabelSpan], [themeSelect, themeLabelSpan]] as const) {
    const group = el("section", { className: "setting-group" });
    group.append(el("h2", { text: title.textContent || "" }));
    for (const option of Array.from(select.options)) {
      const button = el("button");
      const system = select === langSelect ? (detectDeviceLocale(navigator.language) === "ru" ? "Русский" : "English")
        : i18n.t(matchMedia("(prefers-color-scheme: dark)").matches ? "themeDark" : "themeLight");
      const automatic = option.value === "system";
      button.textContent = automatic ? tr(select === langSelect ? "Use device language" : "Use device theme", "Как на устройстве") : option.textContent;
      if (automatic) button.append(el("small", { text: system }));
      if (select === themeSelect) {
        button.dataset.themeOption = option.value;
        const swatch = el("span", { className: "theme-swatch" });
        swatch.setAttribute("aria-hidden", "true");
        button.prepend(swatch);
      }
      button.setAttribute("aria-pressed", String(option.selected));
      button.onclick = () => {
        const index = option.index;
        select.value = option.value;
        select.dispatchEvent(new Event("change"));
        const nextGroup = settingsChoices.children[select === langSelect ? 0 : 1];
        nextGroup?.querySelectorAll("button")[index]?.focus({ preventScroll: true });
      };
      group.append(button);
    }
    settingsChoices.append(group);
  }
}

function populateLocalizedChrome(): void {
  document.documentElement.lang = i18n.getLocale();
  languageBadge.textContent = i18n.getLocale().toUpperCase();
  document.title = i18n.t("appTitle");
  setHeaderIcon(profileBtn, i18n.t("profile"), "M16 8a4 4 0 1 1-8 0 4 4 0 1 1 8 0ZM4 21a8 6 0 0 1 16 0");
  accountBtn.textContent = i18n.t("account");
  devicesBtn.textContent = i18n.t("devices");
  familyBtn.textContent = i18n.t("family");
  inviteBtn.textContent = i18n.t("inviteMember");
  passwordBtn.textContent = i18n.t("changePassword");
  checkAccessBtn.textContent = i18n.t("checkAccess");
  setHeaderIcon(backBtn, i18n.t("back"), "M20 12H4m7-7-7 7 7 7");
  preferencesBtn.textContent = i18n.t("languageTheme");
  prefsNote.textContent = i18n.t("localPreferences");
  privacyCurtain.textContent = i18n.t("privacyCurtain");
  setHeaderIcon(lockBtn, i18n.t("lockBtn"), "M8 10V7a4 4 0 0 1 8 0v3M6 10h12a2 2 0 0 1 2 2v7a2 2 0 0 1-2 2H6a2 2 0 0 1-2-2v-7a2 2 0 0 1 2-2ZM12 14v3");
  banksBtn.textContent = i18n.t("banksBtn");
  backupBtn.textContent = i18n.t("backupBtn");
  deviceAuthBtn.textContent = i18n.t("quickUnlock");
  settingsBtn.textContent = i18n.t("timersBtn");
  diagBtn.textContent = i18n.t("diagnosticsBtn");
  aboutBtn.textContent = i18n.getLocale() === "ru" ? "О приложении" : "About";
  syncUpdateBtn.textContent = aboutBtn.textContent;
  renderPreferenceWarning();
  signOutBtn.textContent = i18n.t("signOutLocal");
  searchInput.placeholder = tr("Search", "Поиск");
  searchInput.ariaLabel = searchInput.placeholder;
  typeSelect.ariaLabel = i18n.t("allTypes");
  tabButtons.all.textContent = i18n.t("allTab");
  tabButtons.favorites.textContent = i18n.t("favoritesTab");
  tabButtons.recent.textContent = i18n.t("recentHeading");
  newEntryBtn.textContent = i18n.t("addEntry");
  restoreBtn.textContent = i18n.t("restoreFromFile");
  expandBtn.textContent = i18n.t("searchAll");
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
    o.textContent = val === "system" ? `${i18n.t(key)} · ${i18n.t(detectDeviceLocale(navigator.language) === "ru" ? "langRu" : "langEn")}` : i18n.t(key);
    langSelect.append(o);
  }
  langSelect.value = prevLang;

  const prevTheme = themeCtrl.getPreference();
  themeSelect.replaceChildren();
  for (const opt of THEME_OPTIONS) {
    const o = document.createElement("option");
    o.value = opt.id;
    o.textContent = i18n.t(opt.labelKey);
    themeSelect.append(o);
  }
  themeSelect.value = prevTheme;
  renderSettingsChoices();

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

  const pickerNotes: Record<vault_domain_EntryType, string> = {
    WebsiteLogin: tr("Site, login and password", "Адрес сайта, логин и пароль"),
    PaymentCard: tr("Bank, number and expiration", "Банк, номер и срок действия"),
    Password: tr("For Wi-Fi or a service without a site", "Для Wi-Fi или сервиса без сайта"),
    Code: tr("Door, locker or access code", "Для домофона, двери или сейфа"),
    Passport: tr("Document details and dates", "Серия, номер и даты"),
    SecureNote: tr("Text stays hidden until you reveal it", "Текст скрыт до нажатия «Показать»"),
    SimpleNote: tr("Search by title or text", "Поиск по названию и тексту"),
  };
  picker.replaceChildren(el("h2", { text: i18n.t("chooseType") }));
  for (const t of ENTRY_TYPES) {
    const btn = el("button", { text: i18n.entryTypeLabel(t.id) });
    btn.dataset.entryType = t.id;
    btn.className = "chevron";
    menuItem(btn, t.id, i18n.entryTypeLabel(t.id), pickerNotes[t.id]);
    btn.onclick = () => {
      picker.close();
      if (!isUnlocked || currentMode !== "Unlocked" || pendingNewEntryType) return;
      pendingNewEntryType = t.id;
      send({ type: "list_selectable_banks", currentCardBankId: null });
    };
    picker.append(btn);
  }
  const cancel = el("button", { text: i18n.t("cancelBtn") });
  cancel.dataset.icon = "back";
  cancel.onclick = () => picker.close();
  picker.append(cancel);
  renderHome();
  syncControlVisibility();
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
  renderSettingsChoices();
  renderPreferenceWarning();
});
window.addEventListener("languagechange", () => {
  // Refresh only the shell; an open editor and its unsaved text must survive.
  populateLocalizedChrome();
});

function sendSearch(): void {
  send({
    type: "search",
    searchText: searchInput.value,
    typeFilter: (typeSelect.value || null) as vault_domain_EntryType | null,
    favoritesOnly: false,
    tagFilter: [...selectedTags],
  });
}

let copySource: HTMLButtonElement | null = null;
let toastTimer: number | undefined;
let toastIsCopyPending = false;
function dismissCopyToast(): void {
  window.clearTimeout(toastTimer);
  toastIsCopyPending = false;
  delete copyToast.dataset.fading;
  copyToast.replaceChildren();
}
function showToast(message: string, duration = 2200, pending = false): void {
  dismissCopyToast();
  toastIsCopyPending = pending;
  copyToast.textContent = message;
  if (!duration) return;
  toastTimer = window.setTimeout(() => {
    copyToast.dataset.fading = "";
    toastTimer = window.setTimeout(dismissCopyToast, 180);
  }, duration);
}
function showCopyToast(message: string, duration = 1800): void {
  showToast(message, duration, duration === 0);
}
const copy = createCopyAction((text) => navigator.clipboard.writeText(text), (state, label) => {
  if (state === "pending") {
    if (bannerEl.querySelector(".copy-close")) bannerEl.replaceChildren();
    showCopyToast(i18n.t("copying"), 0);
    return;
  }
  if (state === "failed") {
    dismissCopyToast();
    bannerEl.dataset.error = "true";
    bannerEl.textContent = i18n.t("copyFailed");
    const close = el("button", { className: "text-action copy-close", text: i18n.t("closeBtn") });
    close.onclick = () => bannerEl.replaceChildren();
    if (copySource) {
      const retry = el("button", { text: i18n.t("retry") });
      retry.onclick = () => { if (isUnlocked && copySource?.isConnected) copySource.click(); };
      bannerEl.append(retry);
    }
    bannerEl.append(close);
    return;
  }
  if (state === "password") showCopyToast(i18n.t("passwordCopied"), 4500);
  else showCopyToast(i18n.t("copiedNotice", { label }));
});
let nextRequest = 0;
let draftRequest: number | null = null;
let saveRequest: number | null = null;
let draftConfirmed = false;
let queuedSave: Extract<WorkerCommand, { type: "save_draft_entry" }> | null = null;

function persistDraft(draft: vault_domain_DraftPayload): void {
  if (!isUnlocked || !activeEditorHandle || saveRequest !== null) return;
  draftConfirmed = false;
  activeEditorHandle.setDraftStatus("pending");
  draftRequest = ++nextRequest;
  bannerEl.replaceChildren();
  send({ type: "save_draft", draft, requestId: draftRequest });
}

function commitDraft(draft: vault_domain_DraftPayload,
  intent: Extract<WorkerCommand, { type: "save_draft_entry" }>["intent"],
  acknowledgedServerVersion: number | null = null): void {
  if (!activeEditorHandle || saveRequest !== null || !isUnlocked) return;
  if (!draftConfirmed && draftRequest === null) persistDraft(draft);
  saveRequest = ++nextRequest;
  activeEditorHandle.setSaving(true);
  bannerEl.replaceChildren();
  const command = { type: "save_draft_entry" as const, draft, intent, acknowledgedServerVersion, requestId: saveRequest };
  if (draftRequest !== null) queuedSave = command;
  else send(command);
}

function clearWorkspace(): void {
  closeCardCamera?.();
  closeAccess();
  copy.reset();
  if (toastIsCopyPending) dismissCopyToast();
  copySource = null;
  bannerEl.replaceChildren();
  delete bannerEl.dataset.error;
  timerRequest = null;
  diagnosticsRequest = null;
  activeAbout?.dispose();
  activeAbout = null;
  mutation = null;
  workspaceSlot.inert = false;
  draftRequest = saveRequest = queuedSave = null;
  draftConfirmed = false;
  activeDetailHandle?.maskAllSecrets();
  activeDetailHandle = null;
  detailRefresh = null;
  favoriteChanged = false;
  activeEditorHandle?.maskAllSecrets();
  activeEditorHandle = null;
  if (showingDeviceAuthPanel) {
    enrollment.reset();
    activeDeviceAuthAbort?.abort();
    activeDeviceAuthAbort = null;
  }
  if (activeBackupHandle) {
    backupPanelRevision++;
    activeDeviceAuthAbort?.abort();
    activeDeviceAuthAbort = null;
    activeBackupHandle.dispose();
    activeBackupHandle = null;
  }
  if (activeMsecureHandle) {
    activeMsecureRequest = null;
    activeMsecureHandle.dispose();
    activeMsecureHandle = null;
  }
  tagPicker.close();
  activeTagManager?.close();
  activeTagManager = null;
  showingBankManager = false;
  showingSettings = false;
  showingDeviceAuthPanel = false;
  pendingDeviceAuthExportArgs = null;
  workspaceSlot.replaceChildren();
}

function resetLockedView(): void {
  vaultShell.hidden = true;
  privacyCurtain.hidden = true;
  signOutDialog.close();
  signOutBtn.disabled = false;
  signOutBody.replaceChildren();
  picker.close();
  filterSheet.close();
  pwGenDialog.closeAndDiscard();
  pendingNewEntryType = null;
  loaded = false;
  savedScroll = 0;
  latestBanks = latestTags = latestDraftStatuses = items = recent = [];
  selectedTags.clear();
  for (const resolve of pendingTags.values()) resolve({ ok: false, code: "vault_locked" });
  pendingTags.clear();
  totalEntries = 0;
  selectedExportId = downloadedExportId = null;
  page = "vault";
  currentTab = "all";
  searchInput.value = typeSelect.value = "";
  username.replaceChildren();
  draftsCard.replaceChildren();
  profilePage.replaceChildren();
  clearWorkspace();
  renderHome();
  renderNavigation();
  window.scrollTo(0, 0);
}

function maskVisibleSecretsOnly(): void {
  // Modal dialogs are drawn above the privacy curtain, and these list the user's tags.
  filterSheet.close();
  tagPicker.close();
  activeTagManager?.close();
  closeCardCamera?.();
  copy.reset();
  dismissCopyToast();
  if (detailRefresh) {
    detailRefresh = null;
    workspaceSlot.inert = false;
  }
  if (showingDeviceAuthPanel) {
    enrollment.reset();
    bannerEl.replaceChildren();
    renderDeviceAuthPanel();
  }
  auth.mask();
  activeBackupHandle?.mask();
  if (pendingDeviceAuthExportArgs || (activeBackupHandle && activeDeviceAuthAbort)) {
    pendingDeviceAuthExportArgs = null;
    activeBackupHandle?.showExportedFile({ ok: false, code: "os_check_cancelled" });
  }
  activeAccess?.mask();
  activeDetailHandle?.maskAllSecrets();
  activeEditorHandle?.maskAllSecrets();
  pwGenDialog.closeAndDiscard();
  activeDeviceAuthAbort?.abort();
  activeDeviceAuthAbort = null;
  send({ type: "card_ocr_cancel" });
}

// Only a confirmed timer expiry may arm one automatic attempt. A failed or
// cancelled assertion consumes it; a visibility event alone is not authorization.
let automaticEpoch: number | null = null;
let returning = false;
let deviceAttempt = 0;
let pendingUnlock: number | null = null;
function onAutomaticReturn(): void {
  if (automaticEpoch === null || document.visibilityState !== "visible") return;
  const epoch = automaticEpoch;
  automaticEpoch = null;
  if (epoch !== currentSessionEpoch || currentMode !== "Locked" || !deviceAuthEnrolled ||
      !deviceAuthProbe.verified || authInFlight || restarting || passInput.value) return;
  void beginDeviceUnlock();
}

function cancelDeviceUnlock(): void {
  if (pendingUnlock === null) return;
  pendingUnlock = null;
  activeDeviceAuthAbort?.abort();
  activeDeviceAuthAbort = null;
  authInFlight = false;
  releaseTabLock();
  syncControlVisibility();
}

document.addEventListener("visibilitychange", () => {
  if (document.visibilityState === "hidden") {
    returning = false;
    cancelDeviceUnlock();
    if (isUnlocked) {
      privacyCurtain.hidden = false;
      maskVisibleSecretsOnly();
      send({ type: "visibility_hidden" });
    }
  } else if (isUnlocked) {
    returning = true;
    send({ type: "visibility_visible" });
  } else {
    returning = true;
    privacyCurtain.hidden = true;
    onAutomaticReturn();
    if (workerInitialized && !authInFlight && (currentMode === "DisabledLocked" || currentMode === "PasswordChangeUnknown")) {
      send({ type: "sync_now" });
    }
  }
});

function noteUserActivity(): void {
  if (!isUnlocked || document.visibilityState !== "visible" || !privacyCurtain.hidden) return;
  send({ type: "user_activity" });
}
for (const evName of ["pointerdown", "keydown", "input"] as const) {
  window.addEventListener(evName, noteUserActivity, { passive: true });
}

window.addEventListener("online", () => {
  isOnline = true;
  activeAccess?.setOnline(true);
  activeAbout?.setOnline(true);
  activeAbout?.setReadyUpdate(readyUpdate);
  syncControlVisibility();
  if (workerInitialized) send({ type: "set_online", online: true });
});
window.addEventListener("offline", () => {
  isOnline = false;
  activeAccess?.setOnline(false);
  activeAbout?.setOnline(false);
  syncControlVisibility();
  if (workerInitialized) send({ type: "set_online", online: false });
});

searchInput.addEventListener("input", sendSearch);
typeSelect.addEventListener("change", () => { renderHome(); sendSearch(); });
filterSheet.addEventListener("close", () => filterButton.setAttribute("aria-expanded", "false"));

newEntryBtn.addEventListener("click", () => {
  if (currentMode !== "Unlocked") {
    bannerEl.textContent = i18n.t("err_edits_blocked");
    return;
  }
  picker.showModal();
});

bootstrapBtn.dataset.action = "test-bootstrap";
bootstrapBtn.addEventListener("click", async () => {
  if (!allowTestBootstrap || bootstrapBtn.hidden || authInFlight || profileGuard.getActiveProfile()) return;
  if (profileGuard.readBlocked) return syncControlVisibility();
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
  if (authInFlight || restarting) return;
  bannerEl.textContent = "";
  if (!passInput.value) return;
  automaticEpoch = null;
  if (!(await acquireTabLockForAction())) return;
  send({ type: "unlock", password: passInput.value, memoryKib: 32768 });
});

async function beginDeviceUnlock(): Promise<void> {
  if (authInFlight || restarting || currentMode !== "Locked" || !deviceAuthEnrolled || !deviceAuthProbe.verified ||
      document.visibilityState !== "visible") return;
  automaticEpoch = null;
  bannerEl.textContent = "";
  const requestId = ++deviceAttempt;
  pendingUnlock = requestId;
  if (!(await acquireTabLockForAction())) {
    if (pendingUnlock === requestId) pendingUnlock = null;
    return;
  }
  if (pendingUnlock !== requestId || document.visibilityState !== "visible" || currentMode !== "Locked") {
    if (pendingUnlock === requestId) cancelDeviceUnlock();
    else if (!authInFlight) releaseTabLock();
    return;
  }
  send({ type: "device_auth_unlock_begin", requestId, environmentVerified: deviceAuthProbe.verified });
}
unlockDeviceAuthBtn.addEventListener("click", () => void beginDeviceUnlock());

lockBtn.addEventListener("click", () => {
  automaticEpoch = null;
  returning = false;
  authInFlight = false;
  maskVisibleSecretsOnly();
  clearWorkspace();
  vaultShell.hidden = true;
  privacyCurtain.hidden = false;
  send({ type: "lock" });
});

syncBtn.addEventListener("click", () => {
  if (syncBtn.disabled || !isUnlocked) return;
  syncBtn.disabled = true;
  send({ type: "sync_now" });
});

banksBtn.addEventListener("click", () => {
  if (!isUnlocked) return;
  clearWorkspace();
  showingBankManager = true;
  renderBankPanel();
});

tagsBtn.addEventListener("click", () => {
  if (!isUnlocked) return;
  clearWorkspace();
  activeTagManager = renderTagManager({
    i18n, tags: latestTags, readOnly: currentMode !== "Unlocked", onClose: clearWorkspace,
    explain: code => i18n.translateError(code),
    save: (tagId, name, merge) => callTags({ type: "save_tag", tagId, name, merge }),
    remove: tagId => callTags({ type: "delete_tag", tagId }),
  });
  workspaceSlot.replaceChildren(activeTagManager.element);
});

backupBtn.addEventListener("click", () => {
  if (!isUnlocked) return;
  openBackupPanel();
});

importMsecureBtn.addEventListener("click", () => {
  if (!isUnlocked) return;
  openMsecureImportPanel();
});

function openMsecureImportPanel(): void {
  if (!isUnlocked) return;
  clearWorkspace();
  activeMsecureHandle = renderMsecureImportPanel({
    i18n,
    onPreviewCsv: (csvText, fileName) => {
      const requestId = ++nextRequest;
      activeMsecureRequest = requestId;
      send({ type: "msecure_preview", requestId, csvText, fileName });
    },
    onCommitImport: (sessionId, selectedIds) => {
      const requestId = ++nextRequest;
      activeMsecureRequest = requestId;
      send({ type: "msecure_commit", requestId, sessionId, selectedIds });
    },
    onCancelSession: (sessionId) => {
      activeMsecureRequest = null;
      send({ type: "msecure_cancel", sessionId });
    },
    onCancelImport: (sessionId) => {
      // Keep activeMsecureRequest alive so the terminal msecure_commit_result still renders.
      send({ type: "msecure_cancel", sessionId });
    },
    onOpenBackup: () => openBackupPanel(true),
    onClose: clearWorkspace,
  });
  workspaceSlot.replaceChildren(activeMsecureHandle.element);
  renderNavigation();
}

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
  if (!isUnlocked || page !== "syncTitle" || workspaceSlot.childElementCount) return;
  diagnosticsRequest = ++nextRequest;
  send({ type: "get_diagnostics", requestId: diagnosticsRequest });
});

signOutBtn.addEventListener("click", () => {
  send({ type: "check_sign_out" });
});

function openBackupPanel(startCreate = false): void {
  if (!isUnlocked) return;
  clearWorkspace();
  selectedExportId = downloadedExportId;
  const panelId = ++backupPanelRevision;
  activeBackupHandle = renderBackupRestorePanel({
    i18n,
    backupMeta: latestBackupMeta,
    hasPendingExportConfirm: downloadedExportId !== null,
    startCreate,
    entryCount: totalEntries,
    bankCount: latestBanks.length,
    draftCount: latestDraftStatuses.length,
    pendingCount,
    canRestoreOnline: isOnline && currentMode === "Unlocked" && !updateRequired && latestBackupMeta.loadingRestoreCount == null,
    canExportWithDeviceAuth: deviceAuthEnrolled && deviceAuthProbe.verified,
    onCheckBackupPassword: (password, confirmPassword) =>
      send({ type: "check_backup_password", panelId, password, confirmPassword }),
    onExportEncrypted: (masterPassword, filePassword, confirmFilePassword) =>
      send({ type: "export_backup_encrypted", panelId, masterPassword, filePassword, confirmFilePassword }),
    onExportPlaintext: (masterPassword, plaintextWarningAccepted) =>
      send({ type: "export_backup_plaintext", panelId, masterPassword, plaintextWarningAccepted }),
    onExportEncryptedWithDeviceAuth: (filePassword, confirmFilePassword) => {
      pendingDeviceAuthExportArgs = { mode: "encrypted", filePassword, confirmFilePassword };
      send({
        type: "device_auth_export_begin", panelId,
        environmentVerified: deviceAuthProbe.verified,
        mode: "encrypted",
      });
    },
    onExportPlaintextWithDeviceAuth: (plaintextWarningAccepted) => {
      pendingDeviceAuthExportArgs = { mode: "plaintext", plaintextWarningAccepted };
      send({
        type: "device_auth_export_begin", panelId,
        environmentVerified: deviceAuthProbe.verified,
        mode: "plaintext",
      });
    },
    onDownloadStarted: () => {
      if (panelId === backupPanelRevision && isUnlocked) downloadedExportId = selectedExportId;
    },
    onDeclineSaved: () => {
      if (panelId === backupPanelRevision) downloadedExportId = selectedExportId = null;
    },
    onConfirmSaved: () => {
      if (panelId !== backupPanelRevision || !isUnlocked) return;
      if (selectedExportId === null || selectedExportId !== downloadedExportId) {
        activeBackupHandle?.showConfirmationResult({ ok: false, code: "no_pending_export" });
        return;
      }
      send({ type: "confirm_backup_saved", panelId, exportId: selectedExportId });
    },
    onInspectBackup: (fileJson) => send({ type: "inspect_backup", panelId, fileJson }),
    onValidateBackup: (fileJson, filePassword) =>
      send({ type: "validate_backup", panelId, fileJson, filePassword }),
    onRestoreOnline: (backup, lossWarningAccepted, masterPassword) =>
      send({ type: "restore_backup", panelId, backup, lossWarningAccepted, masterPassword }),
    onReconfirmRestore: (currentContentRevision, masterPassword) =>
      send({ type: "reconfirm_restore", panelId, currentContentRevision, masterPassword }),
    onCancelRestore: () => send({ type: "cancel_restore" }),
    onListClear: () => send({ type: "list_clear", panelId }),
    onClear: (entryIds, filter, masterPassword) => send({ type: "clear_entries", panelId, entryIds, filter, masterPassword }),
    onClose: clearWorkspace,
  });
  workspaceSlot.replaceChildren(activeBackupHandle.element);
}

function syncControlVisibility(): void {
  const mode = isUnlocked || restarting || initializingProfile || profileGuard.readBlocked ? "hidden" : currentMode === "Locked" ? "unlock"
    : currentMode === "RequiresOnlineSignIn" || currentMode === "DisabledLocked" ? "reauth" : currentMode === "SignedOut" ? "start" : "hidden";
  checkAccessBtn.hidden = isUnlocked || initializingProfile || currentMode !== "PasswordChangeUnknown";
  checkAccessBtn.disabled = !isOnline || syncBusy;
  auth.update({ mode, busy: authInFlight, online: isOnline, allowTestBootstrap,
    username: mode === "reauth" ? profileGuard.getActiveProfile()?.username : undefined,
    deviceAuth: deviceAuthEnrolled && deviceAuthProbe.verified });
  statusLine.dataset.loading = String(!isUnlocked && (initializingProfile || authInFlight));
  statusLine.textContent = restarting ? (i18n.getLocale() === "ru" ? "Применяем обновление…" : "Applying update…")
    : profileGuard.readBlocked && !isUnlocked
    ? (i18n.getLocale() === "ru" ? "Не удалось прочитать локальный профиль. Проверьте доступ браузера к данным сайта и откройте приложение снова. Не очищайте данные сайта."
      : "Could not read the local profile. Check browser storage access and reopen the app. Do not clear site data.")
    : initializingProfile || authInFlight ? i18n.t("vaultLoading")
    : currentMode === "Wiping" ? i18n.t("signingOut")
    : currentMode === "DisabledLocked" ? i18n.t("accessPaused")
    : currentMode === "PasswordChangeUnknown" ? i18n.t("checkingPasswordChange") : "";
  activeBackupHandle?.setCanRestoreOnline(isOnline && currentMode === "Unlocked" && !updateRequired && latestBackupMeta.loadingRestoreCount == null);
  renderNavigation();
}

function renderDeviceAuthPanel(): void {
  const card = el("section", { className: "card" });
  const top = el("div", { className: "row space-between" });
  top.append(el("h2", { text: i18n.t("deviceAuthTitle") }));
  const closeBtn = el("button", { text: i18n.t("closeBtn") });
  closeBtn.addEventListener("click", clearWorkspace);
  closeBtn.className = "panel-back";
  card.append(closeBtn, top);

  const iphone = deviceAuthProbe.platform === "iphone-home-screen" || deviceAuthProbe.platform === "iphone-safari";
  const ipad = deviceAuthProbe.platform === "ipad-home-screen" || deviceAuthProbe.platform === "ipad-safari";
  const platformLabel = iphone ? "iPhone" : ipad ? "iPad" : deviceAuthProbe.platform;
  const statusText = deviceAuthEnrolled
    ? i18n.t("deviceAuthStatusEnrolled", { platform: platformLabel })
    : i18n.t("deviceAuthStatusOff");
  card.append(el("p", { className: "muted", text: statusText }));

  if (!deviceAuthProbe.verified) {
    const notice = deviceNotice(deviceAuthProbe.reason);
    card.append(el("p", { className: notice === "deviceUnavailable" || notice === "deviceChecking" ? "muted" : "banner-warn",
      text: i18n.t(notice) }));
  }

  if (deviceAuthEnrolled) {
    // A15: Disabling while unlocked requires NO extra password or OS check
    const disableBtn = el("button", { className: "danger", text: i18n.t("deviceAuthDisableBtn") });
    disableBtn.addEventListener("click", () => {
      enrollment.reset();
      bannerEl.replaceChildren();
      send({ type: "device_auth_disable" });
    });
    card.append(disableBtn);
  } else if (deviceAuthProbe.verified && currentMode === "Unlocked") {
    const form = el("fieldset", { className: "form-grid device-enrollment" });
    if (deviceAuthProbe.platform === "windows-chrome") form.append(el("p", { className: "muted", text: i18n.t("enrollWindows") }));
    const pwInput = el("input", {
      type: "password",
      placeholder: i18n.t("deviceMasterLabel"),
    });
    pwInput.setAttribute("aria-label", i18n.t("freshMasterPasswordLabel"));
    pwInput.autocomplete = "current-password";
    const pinLbl = el("label", { className: "device-consent" });
    const pinChk = el("input", { type: "checkbox" });
    pinLbl.append(pinChk, el("span", { text: i18n.t(iphone ? "iphoneConsent" : "deviceAuthPinDisclosure") }));
    const enableBtn = el("button", { className: "primary", text: i18n.t("deviceAuthEnableBtn") });
    const updateEnabled = () => { enableBtn.disabled = !pwInput.value || !pinChk.checked; };
    pwInput.oninput = updateEnabled;
    pwInput.onchange = updateEnabled;
    pinChk.onchange = updateEnabled;
    updateEnabled();
    enableBtn.addEventListener("click", () => {
      if (enrollment.busy || !form.isConnected || !showingDeviceAuthPanel || !isUnlocked || currentMode !== "Unlocked" ||
          !deviceAuthProbe.verified || deviceAuthEnrolled || !pwInput.value || !pinChk.checked) return;
      const requestId = ++nextRequest;
      enrollment.start(requestId, currentSessionEpoch);
      send({
        type: "device_auth_start_enroll",
        requestId,
        masterPassword: pwInput.value,
        environmentVerified: deviceAuthProbe.verified,
        pinRiskDisclosed: pinChk.checked,
      });
      pwInput.value = "";
      updateEnabled();
    });
    form.append(pwInput, pinLbl, enableBtn);
    card.append(form);
  }

  enrollment.render(card, card.querySelector("fieldset") ?? undefined);
  workspaceSlot.replaceChildren(card);
}

type MutationCommand = Extract<WorkerCommand, { type: "delete_bank" | "save_bank" | "delete_entry" | "set_favorite" }>;
let mutation: MutationCommand | null = null;
function submitMutation(cmd: MutationCommand): void {
  if (mutation || !isUnlocked || currentMode !== "Unlocked") return;
  bannerEl.replaceChildren();
  mutation = cmd;
  if (cmd.type === "delete_entry") {
    activeDetailHandle?.maskAllSecrets();
    activeDetailHandle?.setDeleting(true);
  }
  workspaceSlot.inert = true;
  send(cmd);
}

type TagCommand = Extract<WorkerCommand, { type: "set_entry_tags" | "save_tag" | "delete_tag" }>;
type WithoutId<T> = T extends unknown ? Omit<T, "requestId"> : never;
const pendingTags = new Map<number, (reply: TagReply) => void>();
function callTags(cmd: WithoutId<TagCommand>): Promise<TagReply> {
  if (!isUnlocked || currentMode !== "Unlocked") return Promise.resolve({ ok: false, code: "edits_blocked" });
  return new Promise(resolve => {
    const requestId = ++nextRequest;
    pendingTags.set(requestId, resolve);
    send({ ...cmd, requestId } as TagCommand);
  });
}
const tagPicker = createTagPicker({
  i18n, list: () => latestTags, explain: code => i18n.translateError(code),
  create: name => callTags({ type: "save_tag", tagId: null, name, merge: false }),
});
document.body.append(tagPicker.dialog);
const tagAccess: TagAccess = { list: () => latestTags, pick: (ids, done) => tagPicker.open(ids, done) };

function updateTags(tags: readonly TagSummary[]): void {
  if (JSON.stringify(tags) === JSON.stringify(latestTags)) return;
  latestTags = tags;
  activeDetailHandle?.refreshTags();
  activeEditorHandle?.refreshTags();
  activeTagManager?.update(tags);
  tagPicker.refresh();
  if (filterSheet.open) renderFilterChoices();
  // A filter by a tag that no longer exists would hide everything with no chip to remove.
  const gone = [...selectedTags].filter(id => !tags.some(t => t.tagId === id));
  for (const id of gone) selectedTags.delete(id);
  if (gone.length) sendSearch();
}

function renderBankPanel(): void {
  workspaceSlot.replaceChildren(
    renderBankManagerPanel({
      i18n,
      banks: latestBanks,
      readOnly: currentMode !== "Unlocked",
      onSaveBank: (bankId, name, archived) => submitMutation({ type: "save_bank", requestId: ++nextRequest, bankId, name, archived }),
      onDeleteBank: (bankId, expectedChangeSeq) => submitMutation({ type: "delete_bank", requestId: ++nextRequest, bankId, expectedChangeSeq }),
      onClose: clearWorkspace,
    }),
  );
}

function renderTimerSettingsPanel(): void {
  const card = el("section", { className: "card lock-settings" });
  card.append(el("h2", { text: i18n.t("timersPanelTitle") }), el("p", { className: "muted", text: i18n.t("lockFirst") }));
  const selector = (name: string, label: string, durations: number[], selected: number) => {
    const group = el("label", { text: label });
    const select = document.createElement("select");
    select.name = name;
    for (const ms of [...new Set([...durations, selected])].sort((a, b) => a - b)) {
      const option = document.createElement("option");
      option.value = String(ms);
      option.textContent = !ms ? i18n.t("lockNow") : new Intl.NumberFormat(i18n.getLocale(), {
        style: "unit", unit: ms % 60_000 === 0 ? "minute" : "second", unitDisplay: "long",
      }).format(ms / (ms % 60_000 === 0 ? 60_000 : 1000));
      select.append(option);
    }
    select.value = String(selected);
    group.append(select);
    card.append(group);
    return select;
  };
  const idle = selector("idleTimeout", i18n.t("idleTimeoutLabel"), [60_000, 300_000, 900_000, 1_800_000], latestLockPolicy.idleTimeoutMs);
  const background = selector("backgroundTimeout", i18n.t("backgroundTimeoutLabel"), [0, 30_000, 60_000, 300_000], latestLockPolicy.backgroundTimeoutMs);
  const row = el("div", { className: "row" });
  const save = el("button", { className: "primary", text: i18n.t("saveBtn") });
  save.onclick = () => {
    if (timerRequest !== null || !isUnlocked) return;
    timerRequest = ++nextRequest;
    bannerEl.replaceChildren();
    workspaceSlot.inert = true;
    send({ type: "set_lock_policy", requestId: timerRequest,
      policy: { idleTimeoutMs: Number(idle.value), backgroundTimeoutMs: Number(background.value) } });
  };
  const close = el("button", { text: i18n.t("closeBtn") });
  close.onclick = clearWorkspace;
  close.className = "panel-back";
  row.append(save);
  card.append(close, row, deviceAuthBtn, el("p", { className: "muted", text: i18n.t("autoUnlockHint") }));
  workspaceSlot.replaceChildren(card);
}

function renderEntryListRows(
  container: HTMLElement,
  items: readonly vault_domain_EntryListItem[],
): void {
  container.replaceChildren();
  for (const item of items) {
    const li = el("li", { className: "entry-row" });
    const openBtn = el("button", { className: "vault-item" });
    const type = i18n.entryTypeLabel(item.entryType);
    const label = el("span");
    const subtitle = item.entryType === "SimpleNote" ? "" : item.subtitle;
    label.append(el("strong", { text: item.title }), el("span", { className: "muted", text: subtitle || type }));
    const names = tagNames(item.tagIds, latestTags);
    if (names.length) {
      const line = el("span", { className: "entry-tags",
        text: names.slice(0, 2).join(" · ") + (names.length > 2 ? ` · +${names.length - 2}` : "") });
      line.dataset.icon = "tag";
      line.ariaLabel = `${tr("Tags", "Метки")}: ${names.join(", ")}`;
      label.append(line);
    }
    if (item.hasDraft) label.append(el("small", { className: "draft-tag", text: tr("Draft", "Черновик") }));
    openBtn.dataset.favorite = String(item.favorite);
    if (item.favorite) openBtn.ariaDescription = i18n.t("favoritesTab");
    const icon = el("span", { className: "item-icon" });
    icon.dataset.icon = item.entryType;
    icon.setAttribute("aria-hidden", "true");
    openBtn.append(icon, label);
    openBtn.addEventListener("click", () => send({ type: "open_entry", entryId: item.entryId }));
    li.append(openBtn);
    container.append(li);
  }
}

function openEditor(
  draft: vault_domain_DraftPayload,
  conflict: vault_domain_DraftConflictStatus,
  selectableBanks: readonly { readonly bankId: string; readonly name: string; readonly archived: boolean; readonly selectable: boolean }[],
): void {
  clearWorkspace();
  const hadDraft = latestDraftStatuses.some(d => d.draftId === draft.draftId);
  activeEditorHandle = renderEntryEditor({
    hasDraft: hadDraft,
    onKeepDraft: () => {
      if (draftRequest !== null || saveRequest !== null || !activeEditorHandle) return;
      if (!draftConfirmed && !hadDraft) return;
      send({ type: "card_ocr_cancel" });
      clearWorkspace();
    },
    initialDraft: draft,
    conflict,
    selectableBanks,
    tags: tagAccess,
    i18n,
    onDraftChanged: persistDraft,
    onSaveNormal: (d) => commitDraft(d, "NormalSave"),
    onSaveAnywayOutdated: (d, version) => commitDraft(d, "ForceOverwriteOutdated", version),
    onReloadDiscardOutdated: (draftId, targetEntryId) => {
      send({ type: "discard_draft", draftId });
      send({ type: "open_entry", entryId: targetEntryId });
    },
    onSaveAsNewDeleted: (d) => commitDraft(d, "SaveAsNewAfterDelete"),
    onDiscardCancel: (draftId) => {
      send({ type: "card_ocr_cancel" });
      send({ type: "discard_draft", draftId });
      clearWorkspace();
    },
    onOpenPasswordGenerator: () => pwGenDialog.open(),
    onScanCardPhoto: async (file, sideHint) => {
      const editor = activeEditorHandle;
      const startedEpoch = currentSessionEpoch;
      try {
        const { buffer } = await decodeImageSourceToTransientRgba(file, 1280, 1_500_000);
        // B12: Accept selected photo ONLY if vault stayed unlocked on the same editor and session epoch!
        if (
          editor !== activeEditorHandle ||
          !cameraGuard.canAcceptSelectedPhoto(startedEpoch, currentSessionEpoch, isUnlocked)
        ) {
          if (buffer.rgba.byteLength) buffer.rgba.fill(0);
          if (editor === activeEditorHandle) {
            bannerEl.textContent = i18n.t("err_ocr_photo_rejected_locked");
          }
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
        if (editor === activeEditorHandle) {
          activeEditorHandle?.showCardOcrStatus?.("failed");
        }
      }
    },
    onScanCardCamera:
      typeof navigator !== "undefined" && Boolean(navigator.mediaDevices?.getUserMedia)
        ? (sideHint) => {
            const editor = activeEditorHandle;
            const startedEpoch = currentSessionEpoch;
            const current = () => editor === activeEditorHandle && currentMode === "Unlocked" &&
              privacyCurtain.hidden && cameraGuard.canAcceptSelectedPhoto(startedEpoch, currentSessionEpoch, isUnlocked);
            if (!editor || closeCardCamera || !current() || document.visibilityState !== "visible") return;
            closeCardCamera = openCardCamera(entryTranslator(i18n), sideHint, current, ({ width, height, rgba }) => {
              const rgbaBuffer = rgba.buffer as ArrayBuffer;
              send({ type: "card_ocr_scan", width, height, rgbaBuffer, sideHint }, [rgbaBuffer]);
            }, () => { closeCardCamera = null; });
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
  if ("panelId" in msg && (!activeBackupHandle || msg.panelId !== backupPanelRevision || !isUnlocked)) return;
  if (msg.type === "mutation_result") {
    if (detailRefresh?.id === msg.requestId) {
      detailRefresh = null;
      workspaceSlot.inert = false;
      bannerEl.dataset.error = "true";
      bannerEl.textContent = i18n.translateError("favorite_changed");
      return;
    }
    if (!isUnlocked || !mutation || msg.requestId !== mutation.requestId) return;
    const pending = mutation;
    const kind = pending.type;
    mutation = null;
    workspaceSlot.inert = false;
    activeDetailHandle?.setDeleting(false);
    if (msg.ok) {
      if (kind === "delete_entry") clearWorkspace();
      if (pending.type === "set_favorite") {
        favoriteChanged = true;
        activeDetailHandle?.setFavorite(pending.favorite);
      }
      return;
    }
    if (kind === "set_favorite") {
      bannerEl.dataset.error = "true";
      bannerEl.textContent = i18n.translateError(msg.code === "entry_changed" ? "favorite_changed" : "favorite_failed");
      return;
    }
    const code = msg.code === "local_storage_error" || !msg.code
      ? kind === "save_bank" ? "bank_save_failed" : "deletion_failed" : msg.code;
    bannerEl.dataset.error = "true";
    bannerEl.textContent = i18n.translateError(code);
    return;
  }
  if (msg.type === "error") {
    cancelDeviceUnlock();
    initializingProfile = false;
    signOutBtn.disabled = false;
    pendingNewEntryType = null;
    authInFlight = false;
    if (!isUnlocked) {
      releaseTabLock();
    }
    syncControlVisibility();
    bannerEl.textContent = i18n.translateError(msg.code);
    return;
  }

  if (msg.type === "access_result") {
    if (pendingAccess?.id !== msg.requestId) return;
    const { resolve } = pendingAccess;
    pendingAccess = null;
    resolve(msg.result);
    return;
  }
  if (msg.type === "password_result") {
    receivePasswordChange(msg);
    return;
  }
  if (msg.type === "auth_completed") {
    let admissionError: string | null = null;
    try {
      const admit = profileGuard.admitAccount({
        accountId: msg.accountId,
        username: msg.username,
        isAdmin: msg.isAdmin,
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
      if (!admit.ok) admissionError = i18n.t("singleAccountBlocked");
    } catch {
      admissionError = i18n.t("err_profile_write_failed");
    }
    if (admissionError) {
      // Do not process an already queued full view, or let a subsequent unlock use a refused profile.
      const handle = worker.onmessage;
      worker.onmessage = null;
      worker.terminate();
      worker = createVaultWorker();
      worker.onmessage = handle;
      workerInitialized = false;
      initializingProfile = false;
      isUnlocked = false;
      currentMode = "SignedOut";
      resetLockedView();
      bannerEl.textContent = admissionError;
      authInFlight = false;
      releaseTabLock();
      syncControlVisibility();
    } else {
      adminRole = msg.isAdmin;
      auth.clearSecrets();
    }
    return;
  }

  if (msg.type === "lock_policy_result") {
    if (timerRequest !== msg.requestId || !showingSettings || !isUnlocked) return;
    timerRequest = null;
    workspaceSlot.inert = false;
    if (msg.ok) clearWorkspace();
    else bannerEl.textContent = i18n.t("lockSaveFailed");
    return;
  }
  if (msg.type === "automatic_lock") {
    if (currentMode !== "Locked" || currentSessionEpoch !== msg.epoch || authInFlight) return;
    automaticEpoch = msg.epoch;
    if (msg.onReturn || returning) onAutomaticReturn();
    return;
  }
  if (msg.type === "visibility_result") {
    if (msg.unlocked && isUnlocked && document.visibilityState === "visible" && !msg.privacyHidden) {
      privacyCurtain.hidden = true;
      returning = false;
    }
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

  if (msg.type === "backup_confirmation") {
    if (msg.exportId !== selectedExportId) return;
    if (msg.ok && msg.meta) {
      selectedExportId = downloadedExportId = null;
      latestBackupMeta = msg.meta;
    }
    activeBackupHandle?.showConfirmationResult(msg);
    return;
  }
  if (msg.type === "backup_exported") {
    if (msg.ok) selectedExportId = msg.exportId ?? null;
    activeBackupHandle?.showExportedFile(msg);
    return;
  }

  if (msg.type === "clear_list") {
    activeBackupHandle?.showClearList(msg.entries, msg.tags);
    return;
  }

  if (msg.type === "clear_result") {
    activeBackupHandle?.showClearResult(msg.result);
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

  if (msg.type === "msecure_preview_result") {
    if (msg.requestId !== activeMsecureRequest || !activeMsecureHandle) {
      if (msg.ok && msg.sessionId) send({ type: "msecure_cancel", sessionId: msg.sessionId });
      return;
    }
    activeMsecureHandle.showPreviewResult(msg);
    return;
  }

  if (msg.type === "msecure_commit_progress") {
    if (msg.requestId !== activeMsecureRequest || !activeMsecureHandle) return;
    activeMsecureHandle.showProgress(msg.done, msg.total);
    return;
  }

  if (msg.type === "msecure_commit_result") {
    if (msg.requestId !== activeMsecureRequest || !activeMsecureHandle) return;
    activeMsecureRequest = null;
    activeMsecureHandle.showCommitResult(msg);
    return;
  }

  if (msg.type === "card_ocr_suggestion") {
    const note = msg.metrics ? `${msg.metrics.inferenceMs}ms` : undefined;
    activeEditorHandle?.showCardOcrSuggestion(msg.suggestion, note);
    return;
  }

  if (msg.type === "card_ocr_status") {
    activeEditorHandle?.showCardOcrStatus?.(msg.status);
    return;
  }

  if (msg.type === "device_auth_enroll_challenge") {
    if (!enrollment.matches(msg.requestId, currentSessionEpoch) || !showingDeviceAuthPanel ||
        !isUnlocked || currentMode !== "Unlocked" || document.visibilityState !== "visible") return;
    if (!msg.ok || msg.opId === undefined || msg.epoch === undefined || !msg.prfSaltB64 || !msg.accountId) {
      enrollment.complete(false, msg.code);
      return;
    }
    if (msg.epoch !== currentSessionEpoch) return enrollment.complete(false, "device_auth_enroll_cancelled");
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
        onStep: step => {
          if (!ac.signal.aborted && enrollment.matches(msg.requestId, currentSessionEpoch)) enrollment.step(step);
        },
      })
      .then((res) => {
        if (ac.signal.aborted || activeDeviceAuthAbort !== ac || !showingDeviceAuthPanel || !isUnlocked ||
            !enrollment.matches(msg.requestId, currentSessionEpoch) || currentMode !== "Unlocked" || document.visibilityState !== "visible") return;
        activeDeviceAuthAbort = null;
        if (!res.ok) {
          enrollment.failed(res.code);
          send({
            type: "device_auth_finish_enroll",
            requestId: msg.requestId,
            opId: msg.opId!,
            epoch: msg.epoch!,
            ok: false,
          });
          return;
        }
        send({
          type: "device_auth_finish_enroll",
          requestId: msg.requestId,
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
    if (showingDeviceAuthPanel && isUnlocked && currentMode === "Unlocked" &&
        enrollment.matches(msg.requestId, currentSessionEpoch)) enrollment.complete(msg.ok, msg.code);
    return;
  }

  if (msg.type === "device_auth_unlock_challenge") {
    if (msg.requestId !== pendingUnlock || !authInFlight || currentMode !== "Locked" || document.visibilityState !== "visible") return;
    if (!msg.ok || !msg.credentialIdB64 || !msg.prfSaltB64) {
      pendingUnlock = null;
      authInFlight = false;
      syncControlVisibility();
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
        if (ac.signal.aborted || pendingUnlock !== msg.requestId || activeDeviceAuthAbort !== ac) return;
        activeDeviceAuthAbort = null;
        pendingUnlock = null;
        if (!res.ok || document.visibilityState !== "visible" || currentMode !== "Locked") {
          authInFlight = false;
          syncControlVisibility();
          releaseTabLock();
          if (!res.ok) bannerEl.textContent = i18n.translateError(res.code);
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
    const { panelId } = msg;
    const args = pendingDeviceAuthExportArgs;
    pendingDeviceAuthExportArgs = null;
    if (!msg.ok || !msg.credentialIdB64 || !msg.prfSaltB64 || !args) {
      activeBackupHandle?.showExportedFile({ ok: false, code: msg.code ?? "device_auth_not_enrolled" });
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
        if (panelId !== backupPanelRevision || !activeBackupHandle || !isUnlocked || ac.signal.aborted) return;
        if (activeDeviceAuthAbort === ac) activeDeviceAuthAbort = null;
        if (!res.ok) {
          activeBackupHandle.showExportedFile({ ok: false, code: res.code });
          return;
        }
        if (args.mode === "encrypted") {
          send({
            type: "export_backup_encrypted", panelId,
            deviceAuthPrfOutputB64: res.prfOutputB64,
            environmentVerified: deviceAuthProbe.verified,
            filePassword: args.filePassword,
            confirmFilePassword: args.confirmFilePassword,
          });
        } else {
          send({
            type: "export_backup_plaintext", panelId,
            deviceAuthPrfOutputB64: res.prfOutputB64,
            environmentVerified: deviceAuthProbe.verified,
            plaintextWarningAccepted: args.plaintextWarningAccepted,
          });
        }
      });
    return;
  }

  if (msg.type === "diagnostics") {
    if (!isUnlocked || page !== "syncTitle" || diagnosticsRequest !== msg.requestId || workspaceSlot.childElementCount) return;
    clearWorkspace();
    workspaceSlot.replaceChildren(
      renderDiagnosticsPanel({
        i18n,
        snapshot: { ...msg.snapshot, appVersion: runningVersion() },
        onCopy: (text) => void copy.run(text, i18n.t("errorCode")),
        onClose: clearWorkspace,
      }),
    );
    return;
  }

  if (msg.type === "sign_out_check") {
    if (!isUnlocked || page !== "account" || signOutDialog.open) return;
    signOutBody.textContent = msg.check.requiresConfirmation ? i18n.t("signOutCounts", {
      outbox: msg.check.outboxCount, drafts: msg.check.draftCount,
    }) : i18n.t("signOutClean");
    signOutDiscardBtn.textContent = i18n.t(msg.check.requiresConfirmation ? "signOutDiscardBtn" : "signOutBtn");
    signOutDialog.showModal();
    return;
  }

  if (!isUnlocked && msg.type !== "state") return;

  if (msg.type === "tag_result") {
    updateTags(msg.tags);
    const resolve = pendingTags.get(msg.requestId);
    pendingTags.delete(msg.requestId);
    resolve?.(msg);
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
    if (!isUnlocked || msg.epoch !== currentSessionEpoch) return;
    if (msg.refreshId !== undefined) {
      if (detailRefresh?.id !== msg.refreshId) return;
      const { accept } = detailRefresh;
      detailRefresh = null;
      workspaceSlot.inert = false;
      accept(msg);
      return;
    }
    clearWorkspace();
    // A favorite upload can advance the record version while this view stays open.
    // Never adopt a newer version for edits or deletion if other fields changed.
    // Tags are saved from this view, on the entry and its draft, so a difference there is expected.
    const withoutTags = (value: unknown) => JSON.stringify(value, (key, v) => key === "tagIds" ? undefined : v);
    const withCurrentEntry = (favorite: boolean, action: (detail: EntryDetail) => void) => {
      if (!favoriteChanged) return action(msg);
      const id = ++nextRequest;
      detailRefresh = { id, generation: msg.generation, accept: fresh => {
        if (fresh.generation !== msg.generation || fresh.entry.entryId !== msg.entry.entryId ||
            withoutTags(fresh.entry.payload) !== withoutTags({ ...msg.entry.payload, favorite }) ||
            withoutTags(fresh.draft) !== withoutTags(msg.draft)) {
          bannerEl.dataset.error = "true";
          bannerEl.textContent = i18n.translateError("favorite_changed");
          return;
        }
        action(fresh);
      } };
      workspaceSlot.inert = true;
      send({ type: "open_entry", entryId: msg.entry.entryId, refreshId: id });
    };
    activeDetailHandle = renderEntryDetailView({
      entry: msg.entry,
      bankName: msg.bankName,
      bankArchived: msg.bankArchived,
      safeUrl: msg.safeUrl,
      hasDraft: msg.draft !== null,
      readOnly: currentMode !== "Unlocked",
      onFavorite: favorite => submitMutation({ type: "set_favorite", requestId: ++nextRequest,
        entryId: msg.entry.entryId, favorite, epoch: msg.epoch, generation: msg.generation }),
      tags: tagAccess,
      onTags: async ids => {
        const detail = activeDetailHandle;
        bannerEl.replaceChildren();
        workspaceSlot.inert = true;
        const reply = await callTags({ type: "set_entry_tags", entryId: msg.entry.entryId, tagIds: ids });
        if (!detail || activeDetailHandle !== detail) return;
        workspaceSlot.inert = false;
        if (reply.ok) {
          favoriteChanged = true;
          detail.setTagIds(ids);
        } else {
          bannerEl.dataset.error = "true";
          bannerEl.textContent = i18n.translateError(reply.code === "entry_changed" ? "favorite_changed" : reply.code ?? "tag_save_failed");
        }
      },
      onEdit: favorite => withCurrentEntry(favorite, detail => {
        const draft: vault_domain_DraftPayload = detail.draft ?? {
          draftId: detail.entry.entryId,
          targetEntryId: detail.entry.entryId,
          baseServerVersion: detail.entry.changeSeq,
          updatedAt: new Date().toISOString().replace(/\.\d{3}Z$/, "Z"),
          entry: detail.entry.payload,
        };
        openEditor(draft, detail.conflict, detail.selectableBanks);
      }),
      onDelete: favorite => withCurrentEntry(favorite, detail => {
        submitMutation({ type: "delete_entry", requestId: ++nextRequest, entryId: detail.entry.entryId,
          expectedChangeSeq: detail.entry.changeSeq, hasDraft: detail.draft !== null });
      }),
      onClose: clearWorkspace,
      i18n,
      onCopy: (text, label, password, source) => {
        copySource = source;
        void copy.run(text, label, password);
      },
    });
    workspaceSlot.replaceChildren(activeDetailHandle.element);
    return;
  }

  if (msg.type === "draft_detail") {
    openEditor(msg.draft, msg.conflict, msg.selectableBanks);
    return;
  }

  if (msg.type === "draft_saved") {
    if (!activeEditorHandle || draftRequest !== msg.requestId) return;
    draftRequest = null;
    draftConfirmed = !msg.error;
    activeEditorHandle.setDraftStatus(msg.error ? "failed" : "saved");
    const waiting = queuedSave;
    queuedSave = null;
    if (msg.error) {
      saveRequest = null;
      activeEditorHandle.setSaving(false);
      bannerEl.dataset.error = "true";
      bannerEl.textContent = i18n.t("err_draft_storage_error");
      const retry = el("button", { text: i18n.t("retryDraft") });
      retry.onclick = () => { if (activeEditorHandle) persistDraft(activeEditorHandle.getCurrentDraft()); };
      bannerEl.append(retry);
    } else if (waiting) send(waiting);
    return;
  }

  if (msg.type === "save_result") {
    if (!activeEditorHandle || saveRequest !== msg.requestId) return;
    saveRequest = null;
    activeEditorHandle.setSaving(false);
    if (msg.ok) {
      bannerEl.textContent = "";
      clearWorkspace();
      if (page === "drafts") navigate("vault");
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
      bannerEl.dataset.error = "true";
      bannerEl.textContent = i18n.translateError(msg.decision.code);
      if (msg.decision.code === "local_storage_error" && draftConfirmed) {
        activeEditorHandle.setSaving(false, true);
        bannerEl.append(" ", i18n.t("draftSafe"));
      }
    } else if (msg.txConflict) {
      bannerEl.textContent = i18n.t(msg.txConflict === "Deleted" ? "draftDeletedWarn" : "draftOutdatedWarn");
    }
    return;
  }

  if (msg.type === "state") {
    initializingProfile = false;
    pendingCount = msg.state.outboxCount;
    syncBusy = msg.state.activeSyncOpId != null;
    // Keep fast exchanges invisible. The existing notice prioritizes offline,
    // pending changes and errors over this delayed progress hint.
    if (!syncBusy || !msg.unlocked) {
      window.clearTimeout(slowSyncTimer);
      slowSyncTimer = undefined;
      slowSync = false;
    } else if (slowSyncTimer === undefined) {
      slowSyncTimer = window.setTimeout(() => {
        slowSync = true;
        renderNavigation();
      }, 1_500);
    }
    updateRequired = msg.state.syncPausedUpdate;
    syncFailed = msg.sync.failed;
    lastSync = msg.sync.lastSyncAt;
    const justOpened = msg.unlocked && !isUnlocked;
    const enrollmentChanged = deviceAuthEnrolled !== msg.deviceAuthEnrolled;
    isUnlocked = msg.unlocked;
    if (msg.state.mode !== "Locked") automaticEpoch = null;
    if (msg.unlocked) {
      if (justOpened) {
        returning = false;
        if (document.visibilityState === "hidden") {
          privacyCurtain.hidden = false;
          send({ type: "visibility_hidden" });
        }
      }
      authInFlight = false;
    }
    currentMode = msg.state.mode;
    if (!msg.unlocked || currentMode !== "Unlocked" || currentSessionEpoch !== msg.state.sessionEpoch) closeCardCamera?.();
    if (detailRefresh && (currentSessionEpoch !== msg.state.sessionEpoch || detailRefresh.generation !== msg.state.generation ||
        currentMode !== "Unlocked" || !msg.unlocked)) clearWorkspace();
    if (mutation?.type === "set_favorite" && (mutation.epoch !== msg.state.sessionEpoch ||
        mutation.generation !== msg.state.generation || !msg.unlocked)) clearWorkspace();
    if (showingDeviceAuthPanel && (currentMode !== "Unlocked" || currentSessionEpoch !== msg.state.sessionEpoch)) clearWorkspace();
    if (msg.isAdmin !== undefined && msg.isAdmin !== adminRole) {
      adminRole = msg.isAdmin;
      try { profileGuard.updateRole(msg.state.accountId, msg.state.deviceAuthId, adminRole); }
      catch { /* Only the offline display hint is stale; authority stays on the server. */ }
      updateAccountActions();
      renderHome();
    }
    if (activeAccess && (currentMode !== "Unlocked" || (accessRoute === "family" && !adminRole))) clearWorkspace();
    workerInitialized = msg.state.mode !== "SignedOut";
    currentSessionEpoch = msg.state.sessionEpoch;
    deviceAuthEnrolled = msg.deviceAuthEnrolled;
    latestLockPolicy = msg.lockPolicy;
    latestBackupMeta = msg.backupMeta;
    if (msg.totalEntries !== undefined) totalEntries = msg.totalEntries;
    if (msg.pendingExportId !== downloadedExportId) downloadedExportId = null;
    vaultShell.hidden = !msg.unlocked;
    syncControlVisibility();
    if (showingDeviceAuthPanel && msg.unlocked && enrollmentChanged) {
      renderDeviceAuthPanel();
    }
    if (!msg.unlocked) {
      resetLockedView();
      if (!authInFlight) {
        releaseTabLock();
      }
    }
    if (msg.state.mode === "SignedOut") {
      authInFlight = false;
      adminRole = undefined;
      try { profileGuard.clearProfile(); }
      catch { bannerEl.textContent = i18n.t("err_profile_write_failed"); }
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
      nowBtn.addEventListener("click", () => openBackupPanel(true));
      const snoozeBtn = el("button", { text: i18n.t("remindLaterBtn") });
      snoozeBtn.addEventListener("click", () => send({ type: "snooze_backup_reminder" }));
      actRow.append(nowBtn, snoozeBtn);
      reminderBanner.append(actRow);
    }

    if (!msg.unlocked) return;
    if (msg.banks) {
      latestBanks = msg.banks;
      if (showingBankManager && !mutation) renderBankPanel();
    }
    if (msg.draftStatuses) {
      latestDraftStatuses = msg.draftStatuses;
      draftsCard.replaceChildren();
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
          li.append(el("span", { text: ds.title ? `${ds.title} · ${note}` : note }));
          const resumeBtn = el("button", { text: i18n.t("openDraftBtn") });
          resumeBtn.addEventListener("click", () => send({ type: "open_draft", draftId: ds.draftId }));
          li.append(resumeBtn);
          ul.append(li);
        }
        draftsCard.append(ul);
      }
    }
    if (msg.tags) updateTags(msg.tags);
    if (msg.recents) recent = msg.recents;
    if (msg.items) {
      items = msg.items;
      loaded = true;
      if (page === "drafts" && !latestDraftStatuses.length && !activeEditorHandle) navigate("vault");
      renderHome();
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
adminRole = existingLocalProfile?.isAdmin;
if (profileGuard.readBlocked) syncControlVisibility();

// Only the fragment carries the one-time invitation. Remove it before any network call.
async function openInvitationLink(): Promise<void> {
  if (!location.hash.startsWith("#invite=")) return;
  const code = invitationCode(location.href, location.href);
  history.replaceState(null, "", location.pathname + location.search);
  if (isUnlocked || authInFlight || profileGuard.getActiveProfile()) {
    bannerEl.textContent = i18n.t("singleAccountBlocked");
    return;
  }
  if (profileGuard.readBlocked) return syncControlVisibility();
  if (!code) {
    bannerEl.textContent = i18n.t("err_invite_not_found");
    return;
  }
  await auth.openInvitation(code);
}

async function previewInvitation(value: string) {
  const code = invitationCode(value, location.href);
  if (!code) return { valid: false, error: i18n.t("err_invite_not_found") };
  const response = await fetch(`${apiBaseUrl}/api/invites/preview`, {
    method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ token: code }),
    redirect: "error", cache: "no-store", signal: AbortSignal.timeout(12_000),
  });
  if (!response.ok) return { valid: false, error: i18n.t("inviteCheckFailed") };
  const preview = await response.json();
  if (preview.valid === true && (preview.role === "Admin" || preview.role === "Member")) {
    return { valid: true, admin: preview.role === "Admin", expiresAt: preview.expiresAt };
  }
  return { valid: false, error: i18n.t(preview.status === "Expired" ? "err_invite_expired"
    : preview.status === "AlreadyRedeemed" ? "err_invite_already_used"
    : preview.status === "Cancelled" ? "err_invite_cancelled" : "err_invite_not_found") };
}
window.addEventListener("hashchange", () => void openInvitationLink());
void openInvitationLink();

// Probe non-secret server capability (/api/health): fail-closed to production mode (bootstrap hidden, blank password)
fetch(`${apiBaseUrl}/api/health`)
  .then((r) => (r.ok ? (r.json() as Promise<{ allowTestBootstrap?: unknown }>) : null))
  .then((data) => {
    allowTestBootstrap = data?.allowTestBootstrap === true;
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
    online: isOnline,
    apiBaseUrl: existingLocalProfile.apiBaseUrl,
    isAdmin: existingLocalProfile.isAdmin,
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
