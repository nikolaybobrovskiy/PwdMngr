import type {
  backup_format_BackupHeaderInfo,
  backup_format_ValidatedBackup,
  crypto_format_PasswordPolicyResult,
} from "../../../generated/ak0/ClientCore/ClientCore.ts";
import type { BackupReminderMeta } from "../adapters/idb.ts";
import type { I18nController } from "../i18n/messages.ts";
import type { DiagnosticsSnapshot, ValidatedRestoreResult } from "../worker/vaultRuntime.ts";
import { el } from "./entryForms.ts";

/**
 * Slice 1C Backup/Validate/Restore Panel & Local-Only Diagnostics Panel (A12, A13, A17, A18, A41, B3, B5, B6, R11).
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
  showRestoreResult(result: ValidatedRestoreResult): void;
  setCanRestoreOnline(canRestoreOnline: boolean): void;
}

export function renderBackupRestorePanel(opts: {
  readonly i18n: I18nController;
  readonly backupMeta: BackupReminderMeta;
  readonly hasPendingExportConfirm: boolean;
  readonly canRestoreOnline: boolean;
  readonly canExportWithDeviceAuth?: boolean;
  readonly onCheckBackupPassword: (password: string, confirmPassword: string) => void;
  readonly onExportEncrypted: (masterPassword: string, filePassword: string, confirmFilePassword: string) => void;
  readonly onExportPlaintext: (masterPassword: string, plaintextWarningAccepted: boolean) => void;
  readonly onExportEncryptedWithDeviceAuth?: (filePassword: string, confirmFilePassword: string) => void;
  readonly onExportPlaintextWithDeviceAuth?: (plaintextWarningAccepted: boolean) => void;
  readonly onConfirmSaved: () => void;
  readonly onInspectBackup: (fileJson: string) => void;
  readonly onValidateBackup: (fileJson: string, filePassword?: string) => void;
  readonly onRestoreOnline: (backup: backup_format_ValidatedBackup, lossWarningAccepted: boolean, masterPassword: string) => void;
  readonly onReconfirmRestore: (currentContentRevision: number, masterPassword: string) => void;
  readonly onCancelRestore: () => void;
  readonly onClose: () => void;
}): BackupPanelHandle {
  const { i18n } = opts;
  const wrap = el("section", { className: "card" });
  const top = el("div", { className: "row space-between" });
  top.append(el("h2", { text: i18n.t("backupPanelTitle") }));
  const closeBtn = el("button", { text: i18n.t("closeBtn") });
  closeBtn.addEventListener("click", opts.onClose);
  top.append(closeBtn);
  wrap.append(top);

  // B5: Display last confirmed backup date and last restore / source creation dates separately
  const metaBox = el("div", { className: "muted" });
  metaBox.append(
    el("div", {
      text: i18n.t("lastBackupDate", { date: i18n.formatDate(opts.backupMeta.lastConfirmedBackupAt) }),
    }),
    el("div", {
      text: i18n.t("lastRestoreDate", { date: i18n.formatDate(opts.backupMeta.lastRestoreAt) }),
    }),
  );
  if (opts.backupMeta.lastRestoreSourceCreatedAt) {
    metaBox.append(
      el("div", {
        text: i18n.t("restoreSourceDate", {
          date: i18n.formatDate(opts.backupMeta.lastRestoreSourceCreatedAt),
        }),
      }),
    );
  }
  wrap.append(metaBox);

  // --- EXPORT SECTION ---
  const exportBox = el("div", { className: "subcard" });
  exportBox.append(
    el("h3", { text: i18n.t("exportSectionTitle") }),
    el("p", { className: "muted", text: i18n.t("exportOtherDeviceNote") }),
  );

  const modeSelect = document.createElement("select");
  const optEnc = document.createElement("option");
  optEnc.value = "encrypted";
  optEnc.textContent = i18n.t("exportEncryptedMode");
  const optPlain = document.createElement("option");
  optPlain.value = "plaintext";
  optPlain.textContent = i18n.t("exportPlaintextMode");
  modeSelect.append(optEnc, optPlain);

  const masterPwInput = el("input", {
    type: "password",
    placeholder: i18n.t("freshMasterPasswordLabel"),
  });

  // Encrypted A41 double-entry password fields + 5-segment strength bar
  const encFields = el("div", { className: "form-grid" });
  const filePw1 = el("input", {
    type: "password",
    placeholder: i18n.t("backupFilePasswordLabel"),
  });
  const filePw2 = el("input", {
    type: "password",
    placeholder: i18n.t("backupFilePasswordConfirmLabel"),
  });
  const meterWrap = el("div", { className: "strength-meter" });
  const segments: HTMLElement[] = [];
  for (let i = 0; i < 5; i++) {
    const s = el("span", { className: "strength-seg" });
    segments.push(s);
    meterWrap.append(s);
  }
  const policyMsg = el("p", { className: "muted", text: "" });
  const checkPw = () => opts.onCheckBackupPassword(filePw1.value, filePw2.value);
  filePw1.addEventListener("input", checkPw);
  filePw2.addEventListener("input", checkPw);
  encFields.append(filePw1, filePw2, meterWrap, policyMsg);

  // Plaintext explicit warning checkbox
  const plainFields = el("label", { className: "checkbox-row" });
  const plainAck = el("input", { type: "checkbox" });
  plainFields.append(plainAck, el("span", { text: i18n.t("plaintextWarningText") }));
  plainFields.hidden = true;

  modeSelect.addEventListener("change", () => {
    const isPlain = modeSelect.value === "plaintext";
    encFields.hidden = isPlain;
    plainFields.hidden = !isPlain;
  });

  const exportBtnRow = el("div", { className: "row" });
  const exportBtn = el("button", { className: "primary", text: i18n.t("exportNowBtn") });
  exportBtnRow.append(exportBtn);
  if (opts.canExportWithDeviceAuth && (opts.onExportEncryptedWithDeviceAuth || opts.onExportPlaintextWithDeviceAuth)) {
    const daExportBtn = el("button", { text: i18n.t("exportWithDeviceAuthBtn") });
    daExportBtn.addEventListener("click", () => {
      exportStatus.textContent = "";
      if (modeSelect.value === "plaintext") {
        opts.onExportPlaintextWithDeviceAuth?.(plainAck.checked);
      } else {
        opts.onExportEncryptedWithDeviceAuth?.(filePw1.value, filePw2.value);
      }
    });
    exportBtnRow.append(daExportBtn);
  }
  const exportStatus = el("p", { className: "banner-warn", text: "" });

  // Explicit "I saved the file" confirmation banner (§5 / B5)
  const confirmBox = el("div", { className: "reminder-banner" });
  confirmBox.hidden = !opts.hasPendingExportConfirm;
  confirmBox.append(el("span", { text: i18n.t("confirmSavedPrompt") }));
  const confirmBtn = el("button", { className: "primary", text: i18n.t("confirmSavedBtn") });
  confirmBtn.addEventListener("click", () => {
    confirmBox.hidden = true;
    opts.onConfirmSaved();
  });
  confirmBox.append(confirmBtn);

  exportBtn.addEventListener("click", () => {
    exportStatus.textContent = "";
    if (modeSelect.value === "plaintext") {
      opts.onExportPlaintext(masterPwInput.value, plainAck.checked);
    } else {
      opts.onExportEncrypted(masterPwInput.value, filePw1.value, filePw2.value);
    }
  });

  exportBox.append(
    modeSelect,
    masterPwInput,
    encFields,
    plainFields,
    exportBtnRow,
    exportStatus,
    confirmBox,
  );
  wrap.append(exportBox);

  // --- VALIDATE OFFLINE & RESTORE ONLINE SECTION ---
  const valBox = el("div", { className: "subcard" });
  valBox.append(el("h3", { text: i18n.t("validateSectionTitle") }));

  const fileInput = el("input", { type: "file" });
  fileInput.accept = ".json,application/json";
  let loadedFileJson = "";
  let validatedBackup: backup_format_ValidatedBackup | null = null;

  const decryptPwInput = el("input", {
    type: "password",
    placeholder: i18n.t("backupDecryptPasswordLabel"),
  });
  decryptPwInput.hidden = true;

  const validateBtn = el("button", { text: i18n.t("validateOfflineBtn") });
  validateBtn.hidden = true;
  const valStatus = el("p", { className: "muted", text: "" });
  const valError = el("p", { className: "banner-warn", text: "" });

  fileInput.addEventListener("change", async () => {
    valStatus.textContent = "";
    valError.textContent = "";
    validatedBackup = null;
    loadedFileJson = "";
    validateBtn.hidden = true;
    decryptPwInput.hidden = true;
    restoreBox.hidden = true;
    a18Box.hidden = true;
    const f = fileInput.files?.[0];
    if (!f) return;
    loadedFileJson = await f.text();
    opts.onInspectBackup(loadedFileJson);
  });

  validateBtn.addEventListener("click", () => {
    valError.textContent = "";
    if (!loadedFileJson) return;
    opts.onValidateBackup(
      loadedFileJson,
      decryptPwInput.hidden ? undefined : decryptPwInput.value,
    );
  });

  // Restore confirmation block (shown ONLY after offline validation succeeds)
  const restoreBox = el("div", { className: "conflict-banner" });
  restoreBox.hidden = true;
  restoreBox.append(el("p", { className: "banner-warn", text: i18n.t("restoreLossWarning") }));
  const lossLabel = el("label", { className: "checkbox-row" });
  const lossAck = el("input", { type: "checkbox" });
  lossLabel.append(lossAck, el("span", { text: i18n.t("restoreLossAck") }));
  const restoreMasterPw = el("input", {
    type: "password",
    placeholder: i18n.t("freshMasterPasswordLabel"),
  });
  const restoreBtn = el("button", { className: "danger", text: i18n.t("restoreOnlineBtn") });
  const restoreOfflineNote = el("p", {
    className: "muted",
    text: i18n.t("err_offline_restore_not_allowed"),
  });
  const applyCanRestoreOnline = (canRestore: boolean) => {
    lossLabel.hidden = !canRestore;
    restoreMasterPw.hidden = !canRestore;
    restoreBtn.hidden = !canRestore;
    restoreOfflineNote.hidden = canRestore;
  };
  applyCanRestoreOnline(opts.canRestoreOnline);
  restoreBtn.addEventListener("click", () => {
    if (!validatedBackup) return;
    opts.onRestoreOnline(validatedBackup, lossAck.checked, restoreMasterPw.value);
  });
  restoreBox.append(lossLabel, restoreMasterPw, restoreBtn, restoreOfflineNote);

  // A18 Revision-Changed reconfirmation block
  const a18Box = el("div", { className: "conflict-banner" });
  a18Box.hidden = true;
  let pendingRevision = 0;
  a18Box.append(
    el("p", { className: "banner-warn", text: i18n.t("restoreRevisionChangedWarn") }),
  );
  const a18Row = el("div", { className: "row" });
  const a18CancelBtn = el("button", { text: i18n.t("cancelBtn") });
  const a18ForceBtn = el("button", { className: "danger", text: i18n.t("restoreAnywayBtn") });
  a18CancelBtn.addEventListener("click", () => {
    a18Box.hidden = true;
    opts.onCancelRestore();
  });
  a18ForceBtn.addEventListener("click", () => {
    opts.onReconfirmRestore(pendingRevision, restoreMasterPw.value);
  });
  a18Row.append(a18CancelBtn, a18ForceBtn);
  a18Box.append(a18Row);

  valBox.append(
    fileInput,
    decryptPwInput,
    validateBtn,
    valStatus,
    valError,
    restoreBox,
    a18Box,
  );
  wrap.append(valBox);

  return {
    element: wrap,
    showPasswordPolicy(policy, matches) {
      for (let i = 0; i < 5; i++) {
        segments[i].dataset.active = i < policy.strengthScore ? "true" : "false";
      }
      if (!matches) {
        policyMsg.textContent = i18n.t("err_passwords_do_not_match");
      } else if (policy.isBlocklisted) {
        policyMsg.textContent = i18n.t("err_password_blocklisted");
      } else if (!policy.ok) {
        policyMsg.textContent = i18n.t("err_password_policy_failed");
      } else {
        policyMsg.textContent = `✓ (${policy.length})`;
      }
    },
    showExportedFile(res) {
      if (!res.ok || !res.fileJson) {
        exportStatus.textContent = i18n.translateError(res.code ?? "export_failed");
        return;
      }
      // Trigger local download without confirming yet!
      const blob = new Blob([res.fileJson], { type: "application/json" });
      const url = URL.createObjectURL(blob);
      const a = document.createElement("a");
      const day = (res.createdAt ?? new Date().toISOString()).slice(0, 10);
      a.href = url;
      a.download = `pwdmngr-backup-${day}-${res.encrypted ? "encrypted" : "plaintext"}.json`;
      a.click();
      setTimeout(() => URL.revokeObjectURL(url), 5_000);
      filePw1.value = "";
      filePw2.value = "";
      masterPwInput.value = "";
      confirmBox.hidden = false;
    },
    showHeaderInfo(header) {
      if (header.kind === "Invalid") {
        valError.textContent = i18n.translateError(header.code);
        decryptPwInput.hidden = true;
        validateBtn.hidden = true;
      } else if (header.kind === "Encrypted") {
        decryptPwInput.hidden = false;
        validateBtn.hidden = false;
        valError.textContent = "";
      } else {
        decryptPwInput.hidden = true;
        validateBtn.hidden = false;
        valError.textContent = "";
      }
    },
    showValidationResult(res) {
      if (!res.ok || !res.backup) {
        validatedBackup = null;
        restoreBox.hidden = true;
        valStatus.textContent = "";
        valError.textContent = i18n.translateError(res.code ?? "invalid_backup_schema");
        return;
      }
      valError.textContent = "";
      validatedBackup = res.backup;
      valStatus.textContent = i18n.t("validatedSummary", {
        ver: res.backup.formatVersion,
        kind: i18n.t(res.backup.encrypted ? "backupKindEncrypted" : "backupKindPlaintext"),
        date: i18n.formatDate(res.backup.createdAt),
        entries: res.backup.entryCount,
        banks: res.backup.bankCount,
        archived: res.backup.archivedBankCount,
      });
      restoreBox.hidden = false;
    },
    showRestoreResult(result) {
      if (result.outcome === "Committed") {
        a18Box.hidden = true;
        restoreBox.hidden = true;
        valError.textContent = "";
        valStatus.textContent = i18n.t("restoreSucceeded", { gen: result.newGeneration });
      } else if (result.outcome === "RevisionChanged") {
        pendingRevision = result.currentContentRevision;
        a18Box.hidden = false;
      } else if (result.outcome === "StillUnknown") {
        a18Box.hidden = true;
        valError.textContent = i18n.t("restoreReadOnlyNotice");
      } else if (result.outcome === "AuthFailed") {
        valError.textContent = i18n.t("err_fresh_auth_failed");
      } else if (result.outcome === "DefinitivelyNotCommitted") {
        a18Box.hidden = true;
        valStatus.textContent = i18n.t("restoreCancelled");
      } else if (result.outcome === "Rejected") {
        valError.textContent = i18n.translateError(result.code);
      }
    },
    setCanRestoreOnline(canRestoreOnline) {
      applyCanRestoreOnline(canRestoreOnline);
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
  const wrap = el("section", { className: "card" });
  const top = el("div", { className: "row space-between" });
  top.append(el("h2", { text: i18n.t("diagnosticsTitle") }));
  const closeBtn = el("button", { text: i18n.t("closeBtn") });
  closeBtn.addEventListener("click", opts.onClose);
  top.append(closeBtn);
  wrap.append(top);

  wrap.append(el("p", { className: "muted", text: i18n.t("diagnosticsPrivacyNote") }));

  const pre = el("pre", {
    className: "detail-val",
    text: JSON.stringify(snapshot, null, 2),
  });
  const copyBtn = el("button", { className: "primary", text: i18n.t("copyDiagnosticsBtn") });
  copyBtn.addEventListener("click", () => opts.onCopy(JSON.stringify(snapshot, null, 2)));
  wrap.append(pre, copyBtn);
  return wrap;
}
