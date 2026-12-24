import type {
  backup_format_BackupHeaderInfo,
  backup_format_ValidatedBackup,
  crypto_format_PasswordPolicyResult,
} from "../../../generated/ak0/ClientCore/ClientCore.ts";
import type { BackupReminderMeta } from "../adapters/idb.ts";
import type { I18nController } from "../i18n/messages.ts";
import type { DiagnosticsSnapshot, ValidatedRestoreResult } from "../worker/vaultRuntime.ts";
import { matchesClearFilter, type ClearCandidate, type ClearFilter, type ClearResult } from "../clearFilter.ts";
import type { TagSummary } from "../worker/vaultRuntime.ts";
import { el, ENTRY_TYPES } from "./entryForms.ts";
import { entryCount, toggleChip } from "./tags.ts";

/**
 * Slice 1C Backup/Validate/Restore Panel & Local-Only Diagnostics Panel (A12, A13, A17, A18, A41, B3, B5, B6, R11).
 *
 * Step flow (root `data-step`): home → format → details → exporting → saved;
 * home → verify → restore; home → clear → clearConfirm. Elements used by tests/E2E carry `data-bk`.
 */

export interface BackupPanelHandle {
  readonly element: HTMLElement;
  showPasswordPolicy(policy: crypto_format_PasswordPolicyResult, matches: boolean): void;
  showExportedFile(res: {
    readonly ok: boolean;
    readonly encrypted?: boolean;
    readonly fileJson?: string;
    readonly createdAt?: string;
    readonly entryCount?: number;
    readonly bankCount?: number;
    readonly code?: string;
  }): void;
  showHeaderInfo(header: backup_format_BackupHeaderInfo): void;
  showValidationResult(res: {
    readonly ok: boolean;
    readonly backup?: backup_format_ValidatedBackup;
    readonly code?: string;
  }): void;
  showClearList(entries: readonly ClearCandidate[], tags: readonly TagSummary[]): void;
  showClearResult(result: ClearResult): void;
  showRestoreResult(result: ValidatedRestoreResult): void;
  setCanRestoreOnline(canRestoreOnline: boolean): void;
  /** Answer to onConfirmSaved(). Success requires ok && meta; anything else stays retryable. */
  showConfirmationResult(result: { readonly ok: boolean; readonly code?: string; readonly meta?: BackupReminderMeta }): void;
  /** Clears secrets and file contents, abandons pending requests, returns to the overview. */
  mask(): void;
  /** mask() + stop timers; all later results and clicks are ignored. */
  dispose(): void;
}

type Step = "home" | "format" | "details" | "exporting" | "saved" | "verify" | "restore" | "clear" | "clearConfirm";
type Format = "encrypted" | "plaintext";
const SLOW_MS = 15_000;

export function renderBackupRestorePanel(opts: {
  readonly i18n: I18nController;
  readonly backupMeta: BackupReminderMeta;
  readonly hasPendingExportConfirm: boolean;
  readonly canRestoreOnline: boolean;
  readonly canExportWithDeviceAuth?: boolean;
  readonly startCreate?: boolean;
  readonly entryCount?: number;
  readonly bankCount?: number;
  readonly draftCount?: number;
  readonly pendingCount?: number;
  readonly onCheckBackupPassword: (password: string, confirmPassword: string) => void;
  readonly onExportEncrypted: (masterPassword: string, filePassword: string, confirmFilePassword: string) => void;
  readonly onExportPlaintext: (masterPassword: string, plaintextWarningAccepted: boolean) => void;
  readonly onExportEncryptedWithDeviceAuth?: (filePassword: string, confirmFilePassword: string) => void;
  readonly onExportPlaintextWithDeviceAuth?: (plaintextWarningAccepted: boolean) => void;
  readonly onDownloadStarted?: () => void;
  readonly onDeclineSaved?: () => void;
  readonly onConfirmSaved: () => void;
  readonly onInspectBackup: (fileJson: string) => void;
  readonly onValidateBackup: (fileJson: string, filePassword?: string) => void;
  readonly onRestoreOnline: (backup: backup_format_ValidatedBackup, lossWarningAccepted: boolean, masterPassword: string) => void;
  readonly onReconfirmRestore: (currentContentRevision: number, masterPassword: string) => void;
  readonly onCancelRestore: () => void;
  readonly onListClear?: () => void;
  readonly onClear?: (entryIds: readonly string[], filter: ClearFilter, masterPassword: string) => void;
  readonly onClose: () => void;
}): BackupPanelHandle {
  const { i18n } = opts;
  const ru = i18n.getLocale() === "ru";
  const t = (en: string, rus: string) => (ru ? rus : en);
  const tag = <T extends HTMLElement>(node: T, key: string): T => { node.dataset.bk = key; return node; };
  const btn = (key: string, text: string, className?: string) =>
    tag(el("button", { text, className: className ? `backup-btn ${className}` : "backup-btn" }), key);
  const pw = (key: string, label: string, autocomplete = "current-password") => {
    const input = tag(el("input", { type: "password", placeholder: label }), key);
    input.setAttribute("aria-label", label);
    input.setAttribute("autocomplete", autocomplete);
    return input;
  };
  const note = (key: string, className = "muted") => {
    const p = tag(el("p", { className, text: "" }), key);
    p.setAttribute("role", "status");
    p.hidden = true;
    return p;
  };
  const say = (node: HTMLElement, text: string) => { node.textContent = text; node.hidden = !text; };

  let disposed = false;
  let step: Step = "home";
  const timers = new Set<ReturnType<typeof setTimeout>>();
  const later = (fn: () => void, ms: number) => {
    const id = setTimeout(() => { timers.delete(id); if (!disposed) fn(); }, ms);
    timers.add(id);
    return id;
  };
  const stopTimer = (id: ReturnType<typeof setTimeout> | null) => { if (id !== null) { clearTimeout(id); timers.delete(id); } };

  const wrap = el("section", { className: "card backup-panel" });
  const top = el("div", { className: "row space-between backup-top" });
  const heading = el("h2");
  top.append(heading);
  const closeBtn = btn("close", i18n.t("closeBtn"));
  closeBtn.addEventListener("click", () => { if (!disposed) opts.onClose(); });
  top.append(closeBtn);
  wrap.append(top);

  // B5: confirmed backup date and restore dates are separate facts.
  const metaBox = tag(el("div", { className: "muted backup-meta" }), "meta");
  let lastBackupAt = opts.backupMeta.lastConfirmedBackupAt;
  const renderMeta = (meta: BackupReminderMeta) => {
    lastBackupAt = meta.lastConfirmedBackupAt;
    const rows = [
      tag(el("div", { text: i18n.t("lastBackupDate", { date: i18n.formatDate(meta.lastConfirmedBackupAt) }) }), "meta-backup"),
      tag(el("div", { text: i18n.t("lastRestoreDate", { date: i18n.formatDate(meta.lastRestoreAt) }) }), "meta-restore"),
    ];
    if (meta.lastRestoreSourceCreatedAt) {
      rows.push(tag(el("div", {
        text: i18n.t("restoreSourceDate", { date: i18n.formatDate(meta.lastRestoreSourceCreatedAt) }),
      }), "meta-source"));
    }
    metaBox.replaceChildren(...rows);
  };
  renderMeta(opts.backupMeta);
  wrap.append(metaBox);

  const stepBox = (name: Step) => {
    const box = el("div", { className: "subcard backup-step" });
    box.dataset.stepPanel = name;
    return box;
  };

  // ---------------- HOME ----------------
  const home = stepBox("home");
  const createBtn = btn("create", t("Create backup", "Создать копию"), "primary");
  const openVerifyBtn = btn("open-verify", t("Check a file", "Проверить копию"));
  const openRestoreBtn = btn("open-restore", t("Restore from a file", "Восстановить из копии"));
  openVerifyBtn.dataset.icon = "SimpleNote";
  openRestoreBtn.dataset.icon = "clock";
  openVerifyBtn.append(el("small", { text: t("Leaves your vault unchanged", "Не меняет записи") }));
  openRestoreBtn.append(el("small", { text: t("Replaces entries, banks and tags", "Заменит записи, банки и метки") }));
  const openClearBtn = btn("open-clear", t("Delete entries", "Удалить записи"));
  openClearBtn.dataset.icon = "trash";
  openClearBtn.append(el("small", { text: t("The whole vault, or by tag and type", "Всё хранилище или по меткам и типам") }));
  const clearDone = note("clear-done");
  const homeNote = note("home-note", "banner-warn");
  const homeActions = el("div", { className: "backup-actions" });
  homeActions.append(clearDone, createBtn, openVerifyBtn, openRestoreBtn, openClearBtn);
  home.append(el("p", { className: "muted", text: i18n.t("exportOtherDeviceNote") }), homeActions, homeNote);

  // ---------------- FORMAT ----------------
  const format = stepBox("format");
  format.append(el("h3", { text: t("Choose the file format", "Выберите формат файла") }));
  const encChoice = btn("format-encrypted", t("With password", "С паролем"), "backup-choice");
  const plainChoice = btn("format-plaintext", t("Without password", "Без пароля"), "backup-choice");
  encChoice.dataset.icon = "lock";
  plainChoice.dataset.icon = "warn";
  encChoice.append(el("small", { text: t("Recommended for storage", "Рекомендуется для хранения") }));
  plainChoice.append(el("small", { text: t("Anyone with the file can read it", "Все данные будут видны в файле") }));
  const formatBack = btn("format-back", t("Back", "Назад"));
  const formatActions = el("div", { className: "backup-actions" });
  formatActions.append(encChoice, plainChoice);
  format.append(
    el("p", { className: "muted", text: t(
      "The file contains saved entries, banks and tags of this device, including unsent saved edits; not drafts, sign-in data or device permissions.",
      "Файл содержит сохранённые записи, банки и метки этого устройства, включая неотправленные сохранённые изменения; без черновиков, данных входа и разрешений устройств.",
    ) }),
    formatActions,
    formatBack,
  );

  // ---------------- DETAILS (file protection + fresh verification) ----------------
  const details = stepBox("details");
  const detailsTitle = el("h3", { text: "" });
  const encFields = el("div", { className: "form-grid" });
  const filePw1 = pw("file-pw", i18n.t("backupFilePasswordLabel"), "new-password");
  const filePw2 = pw("file-pw2", i18n.t("backupFilePasswordConfirmLabel"), "new-password");
  const meterWrap = tag(el("div", { className: "strength-meter" }), "strength");
  const segments: HTMLElement[] = [];
  for (let i = 0; i < 5; i++) {
    const s = el("span", { className: "strength-seg" });
    segments.push(s);
    meterWrap.append(s);
  }
  const policyMsg = tag(el("p", { className: "muted", text: "" }), "policy");
  const withLabel = (input: HTMLInputElement, label: string) => {
    const group = el("label", { className: "backup-field", text: label });
    input.placeholder = "";
    group.append(input);
    return group;
  };
  encFields.append(withLabel(filePw1, t("File password", "Пароль для файла")), meterWrap, policyMsg,
    withLabel(filePw2, t("Repeat file password", "Повторите пароль для файла")));
  const plainWarning = tag(el("p", { className: "banner-warn", text: t(
    "An open file stores every password and secret without encryption. Anyone who gets the file can read it.",
    "Открытый файл хранит все пароли и секреты без шифрования. Любой, кто получит файл, сможет их прочитать.",
  ) }), "plain-warning");
  const authTitle = el("p", { className: "muted", text: t(
    "Confirm it is you: enter the master password or use device verification.",
    "Подтвердите, что это вы: введите мастер-пароль или используйте проверку устройства.",
  ) });
  const masterPw = pw("master-pw", i18n.t("freshMasterPasswordLabel"));
  const submitMaster = btn("submit-master", i18n.t("exportNowBtn"), "primary");
  const canDevice = !!opts.canExportWithDeviceAuth;
  const submitDevice = btn("submit-device", i18n.t("exportWithDeviceAuthBtn"));
  const exportError = note("export-error", "banner-warn");
  const detailsBack = btn("details-back", t("Back", "Назад"));
  const detailsActions = el("div", { className: "backup-actions" });
  detailsActions.append(submitMaster, submitDevice);
  details.append(detailsTitle, encFields, plainWarning, authTitle,
    withLabel(masterPw, t("Current master password", "Текущий мастер-пароль")), detailsActions, exportError, detailsBack);

  // ---------------- EXPORTING ----------------
  const exporting = stepBox("exporting");
  const exportBusy = tag(el("p", { text: t("Preparing the file…", "Готовим файл…") }), "export-busy");
  exportBusy.setAttribute("role", "status");
  const exportSlow = note("export-slow");
  exportSlow.textContent = t("This is taking longer than usual. You can wait or cancel.", "Это занимает больше времени, чем обычно. Можно подождать или отменить.");
  const exportCancel = btn("export-cancel", i18n.t("cancelBtn"));
  exporting.append(exportBusy, exportSlow, exportCancel);

  // ---------------- SAVED? (download initiated → separate confirmation) ----------------
  const saved = stepBox("saved");
  const downloadNote = note("download-note");
  const downloadError = note("download-error", "banner-warn");
  const downloadRetry = btn("download-retry", t("Try the download again", "Повторить скачивание"));
  downloadRetry.hidden = true;
  const confirmQuestion = tag(el("p", { text: i18n.t("confirmSavedPrompt") }), "confirm-question");
  const confirmYes = btn("confirm-yes", i18n.t("confirmSavedBtn"), "primary");
  const confirmNo = btn("confirm-no", t("No or not sure", "Нет или не уверен"));
  const confirmRetry = btn("confirm-retry", t("Record confirmation again", "Записать подтверждение ещё раз"), "primary");
  confirmRetry.hidden = true;
  const confirmStatus = note("confirm-status");
  const confirmDone = btn("confirm-done", t("Done", "Готово"));
  confirmDone.hidden = true;
  const confirmActions = el("div", { className: "backup-actions" });
  confirmActions.append(confirmYes, confirmNo, confirmRetry, confirmDone);
  saved.append(downloadNote, downloadError, downloadRetry, confirmQuestion, confirmActions, confirmStatus,
    el("p", { className: "muted", text: t(
      "A confirmation covers the snapshot taken when the file was created, not later edits.",
      "Подтверждение относится к снимку на момент создания файла, а не к более поздним изменениям.",
    ) }));

  // ---------------- VERIFY (offline, read-only) ----------------
  const verify = stepBox("verify");
  verify.append(
    el("h3", { text: i18n.t("validateSectionTitle") }),
    el("p", { className: "muted", text: t(
      "Checking works offline and does not change the vault.",
      "Проверка работает без сети и не меняет хранилище.",
    ) }),
  );
  const fileInput = tag(el("input", { type: "file" }), "file");
  fileInput.setAttribute("aria-label", i18n.t("chooseBackupFile"));
  fileInput.accept = ".json,application/json";
  const filePicker = el("label", { className: "backup-picker" });
  const fileCaption = tag(el("span", { text: t("Choose file", "Выбрать файл") }), "file-caption");
  fileCaption.dataset.icon = "SimpleNote";
  const fileName = el("span", { className: "muted" });
  fileName.setAttribute("role", "status");
  filePicker.append(fileCaption, fileName, fileInput);
  const decryptPw = pw("decrypt-pw", i18n.t("backupDecryptPasswordLabel"));
  decryptPw.hidden = true;
  const verifyBtn = btn("verify", i18n.t("validateOfflineBtn"), "primary");
  verifyBtn.hidden = true;
  const verifyBusy = note("verify-busy");
  const verifyCancel = btn("verify-cancel", i18n.t("cancelBtn"));
  verifyCancel.hidden = true;
  const verifyError = note("verify-error", "banner-warn");
  const verifySummary = note("verify-summary");
  const toRestore = btn("to-restore", t("Restore from this file…", "Восстановить из этого файла…"), "danger");
  toRestore.hidden = true;
  const verifyBack = btn("verify-back", t("Back", "Назад"));
  verify.append(filePicker, decryptPw, verifyBtn, verifyBusy, verifyCancel, verifyError, verifySummary, toRestore, verifyBack);

  // ---------------- RESTORE (online only) ----------------
  const restore = stepBox("restore");
  restore.append(el("h3", { text: t("Restore", "Восстановление") }));
  const restoreCompare = tag(el("p", { text: "" }), "restore-compare");
  const restoreWarn = tag(el("div", { className: "banner-warn" }), "restore-warning");
  const lossLabel = el("label", { className: "checkbox-row" });
  const lossAck = tag(el("input", { type: "checkbox" }), "restore-ack");
  lossLabel.append(lossAck, el("span", { text: i18n.t("restoreLossAck") }));
  const restorePw = pw("restore-master-pw", i18n.t("freshMasterPasswordLabel"));
  const restoreSubmit = btn("restore-submit", i18n.t("restoreOnlineBtn"), "danger");
  const restoreOffline = note("restore-offline", "banner-warn");
  restoreOffline.textContent = i18n.t("err_offline_restore_not_allowed");
  const a18Box = tag(el("div", { className: "conflict-banner" }), "a18");
  a18Box.hidden = true;
  const a18Cancel = btn("a18-cancel", i18n.t("cancelBtn"));
  const a18Force = btn("a18-force", i18n.t("restoreAnywayBtn"), "danger");
  const a18Row = el("div", { className: "backup-actions" });
  a18Row.append(a18Cancel, a18Force);
  a18Box.append(el("p", { className: "banner-warn", text: i18n.t("restoreRevisionChangedWarn") }),
    el("p", { className: "muted", text: t(
      "Check the box and enter the master password again to restore over the current version.",
      "Снова отметьте согласие и введите мастер-пароль, чтобы восстановить поверх текущей версии.",
    ) }), a18Row);
  const restoreBusy = note("restore-busy");
  const restoreStatus = note("restore-status");
  const restoreError = note("restore-error", "banner-warn");
  const restoreBack = btn("restore-back", t("Back", "Назад"));
  restore.append(restoreCompare, restoreWarn, withLabel(restorePw, t("Current master password", "Текущий мастер-пароль")),
    lossLabel, restoreSubmit, restoreOffline, a18Box,
    restoreBusy, restoreStatus, restoreError, restoreBack);

  // ---------------- CLEAR (choose, then confirm) ----------------
  const clear = stepBox("clear");
  const clearTags = el("div", { className: "tag-choices" });
  const clearTypes = el("div", { className: "tag-choices" });
  const clearTagsTitle = el("p", { className: "clear-heading", text: t("Tags", "Метки") });
  const clearTypesTitle = el("p", { className: "clear-heading", text: t("Entry type", "Тип записи") });
  const clearScope = tag(el("p", { text: "" }), "clear-scope");
  clearScope.setAttribute("role", "status");
  const clearNext = btn("clear-next", t("Continue", "Продолжить"), "primary");
  const clearBack = btn("clear-back", t("Back", "Назад"));
  clear.append(el("p", { className: "muted", text: t(
    "Choose what to delete. With nothing selected, all entries are deleted.",
    "Выберите, что удалить. Если ничего не выбрано, удалятся все записи.",
  ) }), clearTagsTitle, clearTags, clearTypesTitle, clearTypes, clearScope, clearNext, clearBack);

  const clearConfirm = stepBox("clearConfirm");
  const clearFacts = tag(el("div"), "clear-facts");
  const clearWarn = tag(el("div", { className: "banner-warn" }), "clear-warning");
  const clearBackup = btn("clear-backup", t("Create a backup first", "Сначала создать копию"));
  const clearPw = pw("clear-master-pw", i18n.t("freshMasterPasswordLabel"));
  const clearAckLabel = el("label", { className: "checkbox-row" });
  const clearAck = tag(el("input", { type: "checkbox" }), "clear-ack");
  clearAckLabel.append(clearAck, el("span", { text: t("I understand these entries cannot be recovered without a backup.",
    "Я понимаю, что без резервной копии эти записи не восстановить.") }));
  const clearSubmit = btn("clear-submit", "", "danger");
  const clearBusy = note("clear-busy");
  const clearError = note("clear-error", "banner-warn");
  const clearConfirmBack = btn("clear-confirm-back", t("Back", "Назад"));
  clearConfirm.append(clearFacts, clearWarn, clearBackup, withLabel(clearPw, t("Current master password", "Текущий мастер-пароль")),
    clearAckLabel, clearSubmit, clearBusy, clearError, clearConfirmBack);

  wrap.append(home, format, details, exporting, saved, verify, restore, clear, clearConfirm);
  const boxes: Record<Step, HTMLElement> = { home, format, details, exporting, saved, verify, restore, clear, clearConfirm };
  let restoring = false;
  let clearHeading = "";
  const go = (next: Step) => {
    heading.textContent = ({
      home: t("Backups", "Резервные копии"), format: t("Create backup", "Создать копию"),
      details: t("Create backup", "Создать копию"), exporting: t("Creating backup", "Создаём копию"),
      saved: t("Did you save the file?", "Файл сохранился?"),
      verify: restoring ? t("Choose a backup", "Выбор копии") : t("Check a backup", "Проверить копию"),
      restore: t("Replace your vault?", "Заменить хранилище?"),
      clear: t("Delete entries", "Удалить записи"), clearConfirm: clearHeading,
    })[next];
    metaBox.hidden = next !== "home";
    if (wrap.isConnected) window.scrollTo(0, 0);
    step = next;
    wrap.dataset.step = next;
    for (const [name, box] of Object.entries(boxes)) box.hidden = name !== next;
  };

  // ================= EXPORT LOGIC =================
  let chosen: Format | null = null;
  let exportPending = false;
  let exportAbandoned = 0; // cancelled requests whose (FIFO) results must be swallowed
  let exportSlowTimer: ReturnType<typeof setTimeout> | null = null;
  let pendingDownload: { json: string; name: string } | null = null;
  let confirmPending = false;

  const clearExportSecrets = () => {
    filePw1.value = ""; filePw2.value = ""; masterPw.value = ""; policyMsg.textContent = "";
    for (const s of segments) s.dataset.active = "false";
  };
  const refreshDetails = () => {
    const enc = chosen === "encrypted";
    encFields.hidden = !enc;
    plainWarning.hidden = enc;
    submitDevice.hidden = !canDevice || !(enc ? opts.onExportEncryptedWithDeviceAuth : opts.onExportPlaintextWithDeviceAuth);
    const blocked = exportAbandoned > 0;
    submitMaster.disabled = blocked;
    submitDevice.disabled = blocked;
    if (blocked) say(exportError, t("Finishing the cancelled request, try again in a moment.", "Завершаем отменённый запрос, повторите через мгновение."));
  };
  const startFormat = () => {
    chosen = null;
    clearExportSecrets();
    say(exportError, "");
    say(homeNote, "");
    go("format");
  };
  const choose = (f: Format) => {
    chosen = f;
    detailsTitle.textContent = f === "encrypted" ? t("With password", "С паролем") : t("Without password", "Без пароля");
    clearExportSecrets();
    say(exportError, "");
    refreshDetails();
    go("details");
  };
  const fileReady = (): boolean => {
    if (chosen !== "encrypted") return true;
    if (!filePw1.value || !filePw2.value) { say(exportError, t("Enter the file password twice.", "Введите пароль файла дважды.")); return false; }
    if (filePw1.value !== filePw2.value) { say(exportError, i18n.t("err_passwords_do_not_match")); return false; }
    return true;
  };
  const beginExport = () => {
    exportPending = true;
    say(exportError, "");
    exportSlow.hidden = true;
    stopTimer(exportSlowTimer);
    exportSlowTimer = later(() => { if (exportPending) exportSlow.hidden = false; }, SLOW_MS);
    go("exporting");
  };
  createBtn.addEventListener("click", () => { if (!disposed) startFormat(); });
  formatBack.addEventListener("click", () => { if (!disposed) go("home"); });
  encChoice.addEventListener("click", () => { if (!disposed) choose("encrypted"); });
  plainChoice.addEventListener("click", () => { if (!disposed) choose("plaintext"); });
  detailsBack.addEventListener("click", () => { if (!disposed) { clearExportSecrets(); go("format"); } });
  const checkPw = () => { if (!disposed) { say(exportError, ""); opts.onCheckBackupPassword(filePw1.value, filePw2.value); } };
  filePw1.addEventListener("input", checkPw);
  filePw2.addEventListener("input", checkPw);
  submitMaster.addEventListener("click", () => {
    if (disposed || step !== "details" || !chosen || exportPending || exportAbandoned > 0) return;
    if (!fileReady()) return;
    if (!masterPw.value) { say(exportError, t("Enter the master password.", "Введите мастер-пароль.")); return; }
    const m = masterPw.value;
    const enc = chosen === "encrypted";
    const a = filePw1.value, b = filePw2.value;
    beginExport();
    if (enc) opts.onExportEncrypted(m, a, b);
    else opts.onExportPlaintext(m, true);
  });
  submitDevice.addEventListener("click", () => {
    if (disposed || step !== "details" || !chosen || exportPending || exportAbandoned > 0 || submitDevice.hidden) return;
    if (!fileReady()) return;
    const enc = chosen === "encrypted";
    const a = filePw1.value, b = filePw2.value;
    beginExport();
    if (enc) opts.onExportEncryptedWithDeviceAuth?.(a, b);
    else opts.onExportPlaintextWithDeviceAuth?.(true);
  });
  const abandonExport = () => {
    if (!exportPending) return;
    exportPending = false;
    exportAbandoned++;
    stopTimer(exportSlowTimer);
  };
  exportCancel.addEventListener("click", () => {
    if (disposed || step !== "exporting") return;
    abandonExport();
    masterPw.value = "";
    go("details");
    refreshDetails();
  });

  const triggerDownload = (): boolean => {
    if (!pendingDownload) return false;
    try {
      const blob = new Blob([pendingDownload.json], { type: "application/json" });
      const url = URL.createObjectURL(blob);
      const a = document.createElement("a");
      a.href = url;
      a.download = pendingDownload.name;
      try { a.click(); } finally {
        // Release the blob even if the user closed the panel in the meantime.
        setTimeout(() => URL.revokeObjectURL(url), 5_000);
      }
      opts.onDownloadStarted?.();
      pendingDownload = null; // the confirmation step can never download again
      return true;
    } catch {
      return false;
    }
  };
  const showSavedQuestion = (fromEarlier: boolean) => {
    say(downloadError, "");
    downloadRetry.hidden = true;
    say(downloadNote, fromEarlier
      ? t("A backup download was started earlier.", "Ранее было начато скачивание резервной копии.")
      : t("The download has started. Check your downloads folder.", "Скачивание начато. Проверьте папку загрузок."));
    confirmQuestion.hidden = false;
    confirmYes.hidden = false; confirmYes.disabled = false;
    confirmNo.hidden = false; confirmNo.disabled = false;
    confirmRetry.hidden = true; confirmDone.hidden = true;
    say(confirmStatus, "");
    go("saved");
  };
  const askConfirm = () => {
    if (disposed || confirmPending) return;
    confirmPending = true;
    confirmYes.disabled = true; confirmNo.disabled = true; confirmRetry.hidden = true;
    say(confirmStatus, t("Recording the confirmation…", "Записываем подтверждение…"));
    opts.onConfirmSaved();
  };
  confirmYes.addEventListener("click", askConfirm);
  confirmRetry.addEventListener("click", askConfirm);
  confirmNo.addEventListener("click", () => {
    if (disposed || confirmPending) return;
    opts.onDeclineSaved?.();
    say(homeNote, t(
      "The previous confirmed backup date is unchanged. Create a new backup when you can.",
      "Дата прошлой подтверждённой копии не изменилась. Создайте новую копию, когда будет возможность.",
    ));
    go("home");
  });
  confirmDone.addEventListener("click", () => { if (!disposed) go("home"); });
  downloadRetry.addEventListener("click", () => {
    if (disposed) return;
    if (triggerDownload()) showSavedQuestion(false);
  });

  // ================= CLEAR LOGIC =================
  let clearEntries: readonly ClearCandidate[] | null = null;
  let clearing = false;
  let clearSelection: readonly ClearCandidate[] = [];
  const pickedTypes = new Set<ClearCandidate["entryType"]>();
  const pickedTags = new Set<string>();
  const clearFilter = (): ClearFilter => ({ types: [...pickedTypes], tagIds: [...pickedTags] });
  const refreshClear = () => {
    clearSelection = (clearEntries ?? []).filter(e => matchesClearFilter(e, clearFilter()));
    const n = clearSelection.length;
    clearScope.textContent = !clearEntries ? t("Loading…", "Загрузка…")
      : !clearEntries.length ? t("The vault has no entries.", "В хранилище нет записей.")
      : !n ? t("No entries match.", "Подходящих записей нет.")
      : n === clearEntries.length ? t(`Will delete the whole vault: ${entryCount(n, i18n)}`, `Удалится всё хранилище: ${entryCount(n, i18n)}`)
      : t(`Will delete ${n} of ${entryCount(clearEntries.length, i18n)}`, `Удалится: ${n} из ${clearEntries.length}`);
    clearNext.disabled = !n;
  };
  const refreshClearConfirm = () => {
    clearSubmit.disabled = clearing || !clearAck.checked || !clearPw.value;
    clearPw.disabled = clearAck.disabled = clearBackup.disabled = clearConfirmBack.disabled = clearing;
  };
  const resetClearConsent = () => { clearPw.value = ""; clearAck.checked = false; say(clearError, ""); say(clearBusy, ""); refreshClearConfirm(); };
  const chipFor = <T>(name: string, key: T, picked: Set<T>) => {
    const chip = toggleChip(name, picked.has(key));
    chip.addEventListener("click", () => {
      if (disposed) return;
      const on = !picked.delete(key);
      if (on) picked.add(key);
      chip.setAttribute("aria-pressed", String(on));
      if (on) chip.dataset.icon = "check"; else delete chip.dataset.icon;
      refreshClear();
    });
    return chip;
  };
  openClearBtn.addEventListener("click", () => {
    if (disposed || clearing) return;
    clearEntries = null;
    pickedTypes.clear(); pickedTags.clear();
    clearTags.replaceChildren(); clearTypes.replaceChildren();
    clearTagsTitle.hidden = clearTypesTitle.hidden = true;
    say(clearDone, ""); say(homeNote, "");
    refreshClear();
    go("clear");
    opts.onListClear?.();
  });
  clearBack.addEventListener("click", () => { if (!disposed) go("home"); });
  clearNext.addEventListener("click", () => {
    if (disposed || clearNext.disabled) return;
    const n = clearSelection.length;
    const count = entryCount(n, i18n);
    clearHeading = n === clearEntries?.length ? t("Clear the vault?", "Очистить хранилище?") : t(`Delete ${count}?`, `Удалить ${count}?`);
    const shown = clearSelection.slice(0, 5).map(e => el("div", { text: e.title }));
    if (n > 5) shown.push(el("div", { className: "muted", text: t(`and ${n - 5} more`, `и ещё ${n - 5}`) }));
    clearFacts.replaceChildren(...shown);
    clearWarn.replaceChildren(
      el("p", { text: t("The entries and their drafts will be deleted from all your devices after syncing. This cannot be undone.",
        "Записи и их черновики удалятся со всех ваших устройств после синхронизации. Отменить это нельзя.") }),
      el("p", { text: t("Banks, tags and drafts of new entries stay.", "Банки, метки и черновики новых записей останутся.") }),
      el("p", { text: i18n.t("lastBackupDate", { date: i18n.formatDate(lastBackupAt) }) }),
    );
    clearSubmit.textContent = t(`Delete ${count}`, `Удалить ${count}`);
    resetClearConsent();
    go("clearConfirm");
  });
  clearBackup.addEventListener("click", () => { if (!disposed && !clearing) { resetClearConsent(); startFormat(); } });
  clearConfirmBack.addEventListener("click", () => { if (!disposed && !clearing) { resetClearConsent(); go("clear"); } });
  clearPw.addEventListener("input", () => { if (!disposed) refreshClearConfirm(); });
  clearAck.addEventListener("change", () => { if (!disposed) refreshClearConfirm(); });
  clearSubmit.addEventListener("click", () => {
    if (disposed || clearing || step !== "clearConfirm" || !clearAck.checked || !clearPw.value || !clearSelection.length) return;
    const password = clearPw.value;
    resetClearConsent();
    clearing = true;
    say(clearBusy, t("Deleting… Keep the app open.", "Удаляем… Не закрывайте приложение."));
    refreshClearConfirm();
    opts.onClear?.(clearSelection.map(e => e.entryId), clearFilter(), password);
  });

  // ================= VERIFY / RESTORE LOGIC =================
  let loadedFileJson = "";
  let validatedBackup: backup_format_ValidatedBackup | null = null;
  let fileGeneration = 0;
  let headerPending: number | null = null;
  let validationPending: number | null = null;
  let validationAbandoned = false;
  let verifySlowTimer: ReturnType<typeof setTimeout> | null = null;
  let restoreGeneration: number | null = null;
  let restoreInFlight = false;
  let restoreLocked = false; // A17 unknown / committed / superseded: no new restore from this panel
  let queuedHeader = false;
  let canRestoreOnline = opts.canRestoreOnline;
  let pendingRevision: number | null = null;
  let restoreSlowTimer: ReturnType<typeof setTimeout> | null = null;

  const requestHeader = () => {
    if (!loadedFileJson) return;
    if (headerPending !== null) { queuedHeader = true; return; }
    headerPending = fileGeneration;
    opts.onInspectBackup(loadedFileJson);
  };
  const refreshRestore = () => {
    const consent = lossAck.checked && !!restorePw.value;
    const usable = !!validatedBackup && canRestoreOnline && !restoreInFlight && !restoreLocked;
    restoreSubmit.hidden = pendingRevision !== null;
    restoreSubmit.disabled = !(usable && consent);
    a18Force.disabled = !(usable && consent && pendingRevision !== null);
    restoreOffline.hidden = canRestoreOnline;
    lossAck.disabled = restoreInFlight || restoreLocked;
    restorePw.disabled = restoreInFlight || restoreLocked;
  };
  const resetConsent = () => { lossAck.checked = false; restorePw.value = ""; refreshRestore(); };
  const resetVerify = () => {
    say(verifySummary, ""); say(verifyError, ""); say(verifyBusy, "");
    validatedBackup = null;
    toRestore.hidden = true;
    verifyBtn.hidden = true;
    decryptPw.hidden = true;
    decryptPw.value = "";
    pendingRevision = null;
    a18Box.hidden = true;
    say(restoreStatus, ""); say(restoreError, "");
    resetConsent();
  };
  const startVerification = (replace: boolean) => {
    if (disposed || step !== "home") return;
    restoring = replace;
    say(homeNote, "");
    go("verify");
  };
  openVerifyBtn.addEventListener("click", () => startVerification(false));
  openRestoreBtn.addEventListener("click", () => startVerification(true));
  verifyBack.addEventListener("click", () => { if (!disposed) go("home"); });

  fileInput.addEventListener("change", async () => {
    if (disposed) return;
    const generation = ++fileGeneration;
    queuedHeader = false;
    loadedFileJson = "";
    resetVerify();
    if (validationPending !== null) { validationAbandoned = true; verifyCancel.hidden = true; stopTimer(verifySlowTimer); }
    const f = fileInput.files?.[0];
    fileName.textContent = f?.name ?? "";
    if (!f) return;
    try {
      const text = await f.text();
      if (disposed || generation !== fileGeneration) return;
      loadedFileJson = text;
      requestHeader();
    } catch {
      if (!disposed && generation === fileGeneration) say(verifyError, i18n.translateError("invalid_json"));
    }
  });

  verifyBtn.addEventListener("click", () => {
    if (disposed || !loadedFileJson || verifyBtn.hidden) return;
    if (validationPending !== null) {
      if (validationAbandoned) say(verifyError, t("Finishing the previous check, try again in a moment.", "Завершаем предыдущую проверку, повторите через мгновение."));
      return;
    }
    say(verifyError, ""); say(verifySummary, "");
    toRestore.hidden = true;
    validationPending = fileGeneration;
    validationAbandoned = false;
    say(verifyBusy, t("Checking the file…", "Проверяем файл…"));
    verifyCancel.hidden = false;
    stopTimer(verifySlowTimer);
    verifySlowTimer = later(() => {
      if (validationPending !== null && !validationAbandoned) say(verifyBusy, t("Still checking. Large files take longer.", "Проверка продолжается. Большие файлы проверяются дольше."));
    }, SLOW_MS);
    opts.onValidateBackup(loadedFileJson, decryptPw.hidden ? undefined : decryptPw.value);
  });
  verifyCancel.addEventListener("click", () => {
    if (disposed || validationPending === null) return;
    validationAbandoned = true;
    verifyCancel.hidden = true;
    stopTimer(verifySlowTimer);
    say(verifyBusy, "");
    say(verifyError, t("Check cancelled.", "Проверка отменена."));
  });

  const count = (n: number | undefined) => (n === undefined ? t("unknown", "неизвестно") : String(n));
  const renderRestoreFacts = (b: backup_format_ValidatedBackup) => {
    restoreCompare.textContent = t(
      `On this device: entries ${count(opts.entryCount)}, banks ${count(opts.bankCount)}. In the file (${i18n.formatDate(b.createdAt)}): entries ${b.entryCount}, banks ${b.bankCount} (archived ${b.archivedBankCount}). A difference is not the number of lost records.`,
      `На этом устройстве: записей ${count(opts.entryCount)}, банков ${count(opts.bankCount)}. В файле (${i18n.formatDate(b.createdAt)}): записей ${b.entryCount}, банков ${b.bankCount} (в архиве ${b.archivedBankCount}). Разница не равна числу потерянных записей.`,
    );
    restoreWarn.replaceChildren(
      el("p", { text: t(
        "Entries, banks and tags are replaced by the file on all devices, not merged.",
        "Записи, банки и метки заменятся содержимым файла на всех устройствах, без объединения.",
      ) }),
      el("p", { text: t(
        `Drafts (${count(opts.draftCount)}) and unsent changes (${count(opts.pendingCount)}) on this device will be lost, as well as on other devices.`,
        `Черновики (${count(opts.draftCount)}) и неотправленные изменения (${count(opts.pendingCount)}) на этом устройстве будут потеряны, как и на других устройствах.`,
      ) }),
      el("p", { text: i18n.t("restoreLossWarning") }),
    );
  };
  toRestore.addEventListener("click", () => {
    if (disposed || !validatedBackup || restoreLocked) return;
    pendingRevision = null;
    a18Box.hidden = true;
    say(restoreError, ""); say(restoreStatus, "");
    renderRestoreFacts(validatedBackup);
    resetConsent();
    go("restore");
  });
  restoreBack.addEventListener("click", () => {
    if (disposed || restoreInFlight) return;
    resetConsent();
    go("verify");
  });
  lossAck.addEventListener("change", () => { if (!disposed) refreshRestore(); });
  restorePw.addEventListener("input", () => { if (!disposed) refreshRestore(); });

  const beginRestore = () => {
    restoreInFlight = true;
    restoreGeneration = fileGeneration;
    say(restoreError, ""); say(restoreStatus, "");
    say(restoreBusy, t("Restoring… Keep the app open.", "Восстанавливаем… Не закрывайте приложение."));
    stopTimer(restoreSlowTimer);
    restoreSlowTimer = later(() => {
      if (restoreInFlight) say(restoreBusy, t("The server is slow to answer. Its result will be checked; do not start again.", "Сервер отвечает медленно. Результат будет проверен; не запускайте повторно."));
    }, SLOW_MS);
    refreshRestore();
  };
  restoreSubmit.addEventListener("click", () => {
    if (disposed || restoreSubmit.disabled || !validatedBackup || !canRestoreOnline || !lossAck.checked || !restorePw.value) return;
    const m = restorePw.value;
    const b = validatedBackup;
    restorePw.value = "";
    beginRestore();
    opts.onRestoreOnline(b, true, m);
  });
  a18Cancel.addEventListener("click", () => {
    if (disposed || restoreInFlight) return;
    a18Box.hidden = true;
    pendingRevision = null;
    resetConsent();
    say(restoreStatus, t("Restore cancelled. The vault was not changed.", "Восстановление отменено. Хранилище не изменено."));
    opts.onCancelRestore();
  });
  a18Force.addEventListener("click", () => {
    if (disposed || a18Force.disabled || pendingRevision === null || !validatedBackup || !lossAck.checked || !restorePw.value) return;
    const m = restorePw.value;
    const rev = pendingRevision;
    restorePw.value = "";
    beginRestore();
    opts.onReconfirmRestore(rev, m);
  });

  const dropAll = () => {
    resetClearConsent();
    clearEntries = null;
    clearSelection = [];
    clearFacts.replaceChildren();
    clearExportSecrets();
    abandonExport();
    pendingDownload = null;
    loadedFileJson = "";
    fileInput.value = "";
    fileName.textContent = "";
    fileGeneration++;
    if (validationPending !== null) validationAbandoned = true;
    verifyCancel.hidden = true;
    stopTimer(verifySlowTimer);
    resetVerify();
  };

  if (opts.startCreate) go("format");
  else if (opts.hasPendingExportConfirm) showSavedQuestion(true);
  else go("home");
  refreshRestore();

  return {
    element: wrap,
    showPasswordPolicy(policy, matches) {
      if (disposed) return;
      for (let i = 0; i < 5; i++) segments[i].dataset.active = i < policy.strengthScore ? "true" : "false";
      if (!matches) policyMsg.textContent = i18n.t("err_passwords_do_not_match");
      else if (policy.isBlocklisted) policyMsg.textContent = i18n.t("err_password_blocklisted");
      else if (!policy.ok) policyMsg.textContent = i18n.t("err_password_policy_failed");
      else policyMsg.textContent = `✓ (${policy.length})`;
    },
    showExportedFile(res) {
      if (disposed) return;
      if (exportAbandoned > 0) {
        exportAbandoned--;
        if (exportAbandoned === 0 && step === "details") say(exportError, t("Cancelled. No file was created.", "Отменено. Файл не создан."));
        refreshDetails();
        return;
      }
      if (!exportPending) return;
      exportPending = false;
      stopTimer(exportSlowTimer);
      if (!res.ok || !res.fileJson) {
        masterPw.value = "";
        go("details");
        refreshDetails();
        say(exportError, i18n.translateError(res.code ?? "export_failed"));
        return;
      }
      const day = (res.createdAt ?? new Date().toISOString()).slice(0, 10);
      pendingDownload = { json: res.fileJson, name: `pwdmngr-backup-${day}-${res.encrypted ? "encrypted" : "plaintext"}.json` };
      clearExportSecrets();
      chosen = null;
      if (triggerDownload()) { showSavedQuestion(false); return; }
      go("saved");
      say(downloadNote, "");
      say(downloadError, t("The download could not start. Nothing was confirmed.", "Не удалось начать скачивание. Ничего не подтверждено."));
      downloadRetry.hidden = false;
      confirmQuestion.hidden = true; confirmYes.hidden = true; confirmNo.hidden = true; confirmRetry.hidden = true; confirmDone.hidden = true;
    },
    showHeaderInfo(header) {
      if (disposed) return;
      const generation = headerPending;
      headerPending = null;
      if (queuedHeader) { queuedHeader = false; requestHeader(); }
      if (generation === null || generation !== fileGeneration) return;
      if (header.kind === "Invalid") {
        say(verifyError, i18n.translateError(header.code));
        decryptPw.hidden = true;
        verifyBtn.hidden = true;
      } else {
        decryptPw.hidden = header.kind !== "Encrypted";
        verifyBtn.hidden = false;
        say(verifyError, "");
      }
    },
    showValidationResult(res) {
      if (disposed) return;
      const generation = validationPending;
      const abandoned = validationAbandoned;
      validationPending = null;
      validationAbandoned = false;
      verifyCancel.hidden = true;
      stopTimer(verifySlowTimer);
      if (generation === null || abandoned || generation !== fileGeneration) return;
      say(verifyBusy, "");
      if (!res.ok || !res.backup) {
        validatedBackup = null;
        toRestore.hidden = true;
        say(verifySummary, "");
        say(verifyError, i18n.translateError(res.code ?? "invalid_backup_schema"));
        return;
      }
      decryptPw.value = "";
      say(verifyError, "");
      validatedBackup = res.backup;
      resetConsent();
      say(verifySummary, `${i18n.t("validatedSummary", {
        ver: res.backup.formatVersion,
        kind: i18n.t(res.backup.encrypted ? "backupKindEncrypted" : "backupKindPlaintext"),
        date: i18n.formatDate(res.backup.createdAt),
        entries: res.backup.entryCount,
        banks: res.backup.bankCount,
        archived: res.backup.archivedBankCount,
      })}. ${t("A readable file does not prove it covers current data.", "Читаемый файл не доказывает, что он содержит текущие данные.")}`);
      toRestore.hidden = restoreLocked;
    },
    showClearList(entries, tags) {
      if (disposed || step !== "clear") return;
      clearEntries = entries;
      const usedTags = tags.filter(x => entries.some(e => e.tagIds.includes(x.tagId)));
      const usedTypes = ENTRY_TYPES.filter(x => entries.some(e => e.entryType === x.id));
      clearTags.replaceChildren(...usedTags.map(x => chipFor(x.name, x.tagId, pickedTags)));
      clearTypes.replaceChildren(...usedTypes.map(x => chipFor(i18n.entryTypeLabel(x.id), x.id, pickedTypes)));
      clearTagsTitle.hidden = !usedTags.length;
      clearTypesTitle.hidden = !usedTypes.length;
      refreshClear();
    },
    showClearResult(result) {
      if (disposed || !clearing) return;
      clearing = false;
      resetClearConsent();
      if (!result.deleted && result.code) {
        // The panel may have returned to the overview while the app was hidden.
        say(step === "clearConfirm" ? clearError : homeNote, i18n.translateError(result.code));
        return;
      }
      say(clearDone, t(`Deleted: ${entryCount(result.deleted, i18n)}.`, `Удалено: ${entryCount(result.deleted, i18n)}.`));
      if (result.left) {
        say(homeNote, t(`Not deleted: ${result.left}. They changed or could not be saved. Open the list again to check.`,
          `Не удалено: ${result.left}. Записи изменились или удаление не сохранилось. Откройте список ещё раз, чтобы проверить.`));
      }
      go("home");
    },
    showRestoreResult(result) {
      if (disposed) return;
      const mine = restoreInFlight && restoreGeneration === fileGeneration && !!validatedBackup;
      restoreInFlight = false;
      stopTimer(restoreSlowTimer);
      say(restoreBusy, "");
      say(restoreStatus, ""); say(restoreError, "");
      const target = step === "restore" ? restoreError : verifyError;
      const status = step === "restore" ? restoreStatus : verifySummary;
      if (result.outcome === "Committed") {
        restoreLocked = true; pendingRevision = null; a18Box.hidden = true; validatedBackup = null; toRestore.hidden = true;
        say(status, result.localLoadPending || !mine
          ? t("The server confirmed the restore. Finish loading the vault by syncing again. Do not restore the file again.",
              "Замена подтверждена сервером. Чтобы завершить загрузку, повторите синхронизацию. Не восстанавливайте файл повторно.")
          : t("Vault restored. The records are available on this device.",
              "Хранилище восстановлено. Записи доступны на этом устройстве."));
      } else if (result.outcome === "StillUnknown") {
        restoreLocked = true; pendingRevision = null; a18Box.hidden = true; toRestore.hidden = true;
        say(target, i18n.t("restoreReadOnlyNotice"));
      } else if (result.outcome === "Superseded") {
        restoreLocked = true; pendingRevision = null; a18Box.hidden = true; validatedBackup = null; toRestore.hidden = true;
        say(target, t("This restore was superseded by another change. Check the current vault state.", "Восстановление вытеснено другим изменением. Проверьте текущее состояние хранилища."));
      } else if (!mine) {
        pendingRevision = null; a18Box.hidden = true;
        if (result.outcome === "RevisionChanged") {
          say(target, t("The previous restore needs attention. The file changed; check the operation state before continuing.", "Предыдущее восстановление требует внимания. Файл изменён; проверьте состояние операции перед продолжением."));
        }
      } else if (result.outcome === "RevisionChanged") {
        pendingRevision = result.currentContentRevision;
        lossAck.checked = false; restorePw.value = "";
        a18Box.hidden = false;
      } else if (result.outcome === "AuthFailed") {
        restorePw.value = "";
        say(restoreError, i18n.t("err_fresh_auth_failed"));
      } else if (result.outcome === "DefinitivelyNotCommitted") {
        pendingRevision = null; a18Box.hidden = true;
        lossAck.checked = false; restorePw.value = "";
        say(restoreStatus, t("This restore operation was not committed. Your data is unchanged; start again to retry.", "Эта операция восстановления не была применена. Данные не изменены; чтобы повторить, начните заново."));
      } else if (result.outcome === "Rejected") {
        pendingRevision = null; a18Box.hidden = true;
        say(restoreError, i18n.translateError(result.code));
      }
      refreshRestore();
    },
    setCanRestoreOnline(next) {
      if (disposed) return;
      const reconnected = !canRestoreOnline && next;
      canRestoreOnline = next;
      if (reconnected) resetConsent();
      refreshRestore();
    },
    showConfirmationResult(result) {
      if (disposed || !confirmPending) return;
      confirmPending = false;
      if (result.ok && result.meta) {
        renderMeta(result.meta);
        say(confirmStatus, `${t("Saved backup confirmed.", "Сохранение копии отмечено.")} ${i18n.t("lastBackupDate", { date: i18n.formatDate(result.meta.lastConfirmedBackupAt) })}`);
        confirmQuestion.hidden = true; confirmYes.hidden = true; confirmNo.hidden = true; confirmRetry.hidden = true;
        confirmDone.hidden = false;
        return;
      }
      say(confirmStatus, result.ok
        ? t("It is not certain the confirmation was recorded. The previous date is kept.", "Нет уверенности, что подтверждение записано. Прежняя дата сохранена.")
        : `${i18n.translateError(result.code ?? "confirm_failed")} ${t("The previous date is kept.", "Прежняя дата сохранена.")}`);
      confirmYes.hidden = true;
      confirmNo.disabled = false;
      confirmRetry.hidden = false;
    },
    mask() {
      if (disposed) return;
      dropAll();
      confirmPending = false;
      go("home");
    },
    dispose() {
      if (disposed) return;
      dropAll();
      disposed = true;
      for (const id of timers) clearTimeout(id);
      timers.clear();
    },
  };
}

/** B3 / R11 / R5: Local-only technical diagnostics view with zero secrets or identifiers. */
export function renderDiagnosticsPanel(opts: {
  readonly i18n: I18nController;
  readonly snapshot: DiagnosticsSnapshot;
  readonly onCopy: (text: string) => void;
  readonly onClose: () => void;
}): HTMLElement {
  const { i18n, snapshot } = opts;
  const ru = i18n.getLocale() === "ru";
  const t = (en: string, rus: string) => (ru ? rus : en);
  const wrap = el("section", { className: "card backup-panel" });
  const top = el("div", { className: "row space-between backup-top" });
  top.append(el("h2", { text: i18n.t("diagnosticsTitle") }));
  const closeBtn = el("button", { className: "backup-btn", text: i18n.t("closeBtn") });
  closeBtn.dataset.bk = "diag-close";
  closeBtn.addEventListener("click", opts.onClose);
  top.append(closeBtn);
  wrap.append(top);

  wrap.append(el("p", { className: "muted", text: i18n.t("diagnosticsPrivacyNote") }));
  wrap.append(el("p", { className: "muted", text: t(
    "Shown only on this device and never sent anywhere. These details do not confirm that sync works now.",
    "Показывается только на этом устройстве и никуда не отправляется. Эти сведения не подтверждают, что синхронизация работает сейчас.",
  ) }));

  const rows = [
    `${t("Version", "Версия")}: ${snapshot.appVersion}`,
    `${t("Mode", "Режим")}: ${snapshot.mode}`,
    `${t("Pending changes", "Ожидающие изменения")}: ${snapshot.outboxCount}`,
    `${t("Drafts", "Черновики")}: ${snapshot.draftCount}`,
    `${t("Last successful sync", "Последняя успешная синхронизация")}: ${i18n.formatDate(snapshot.lastSyncAt)}`,
  ];
  if (snapshot.lastErrorCode) rows.push(`${t("Error code", "Код ошибки")}: ${snapshot.lastErrorCode}`);
  const pre = el("pre", { className: "detail-val backup-diag", text: rows.join("\n") });
  pre.dataset.bk = "diag-rows";
  wrap.append(pre);
  if (snapshot.lastErrorCode) {
    const code = snapshot.lastErrorCode;
    const copyBtn = el("button", { className: "backup-btn primary", text: t("Copy error code", "Скопировать код ошибки") });
    copyBtn.dataset.bk = "diag-copy";
    copyBtn.addEventListener("click", () => opts.onCopy(code));
    wrap.append(copyBtn);
  }
  return wrap;
}
