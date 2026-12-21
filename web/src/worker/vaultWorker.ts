/// <reference lib="webworker" />
import {
  bytesToBase64,
  loadClientCore,
  type backup_format_BackupHeaderInfo,
  type backup_format_BackupReminderDecision,
  type backup_format_ValidatedBackup,
  type Base64Bytes,
  type card_ocr_CardOcrSuggestion,
  type ClientCore,
  type ClientState,
  type crypto_format_GeneratedPassword,
  type crypto_format_PasswordGenOptions,
  type crypto_format_PasswordPolicyResult,
  type vault_domain_BankChoice,
  type vault_domain_DraftConflictStatus,
  type vault_domain_DraftPayload,
  type vault_domain_DraftSaveDecision,
  type vault_domain_DraftSaveIntent,
  type vault_domain_DraftStatusItem,
  type vault_domain_EntryListItem,
  type vault_domain_EntryType,
  type vault_domain_IndexedBank,
  type vault_domain_IndexedEntry,
  type vault_domain_LockTimerAction,
  type vault_domain_LockTimerPolicy,
  type vault_domain_SignOutCheckResult,
} from "../../../generated/ak0/ClientCore/ClientCore.ts";
import { IdbAccountStore, type BackupReminderMeta } from "../adapters/idb.ts";
import { deriveArgon2idDisposable } from "../adapters/kdf.ts";
import {
  VaultRuntime,
  type DiagnosticsSnapshot,
  type ValidatedRestoreResult,
} from "./vaultRuntime.ts";

/**
 * Dedicated Web Worker hosting synchronous ClientCore.wasm + disposable ak0_wasm_kdf.wasm (A1).
 * Keeps all vault key material, decrypted search index, drafts, and plaintext encryption
 * inside the worker isolate; runs A24 60s polling and wall-clock idle lock checks.
 */

export type WorkerCommand =
  | {
      readonly type: "init";
      readonly apiBaseUrl: string;
      readonly accountId: string;
      readonly deviceAuthId: string;
      readonly bearerToken: string;
      readonly clientWasmUrl: string;
      readonly kdfWasmUrl: string;
    }
  | { readonly type: "unlock"; readonly password: string; readonly memoryKib?: number }
  | { readonly type: "lock" }
  | { readonly type: "set_online"; readonly online: boolean }
  | { readonly type: "sync_now" }
  | {
      readonly type: "search";
      readonly searchText: string;
      readonly typeFilter: vault_domain_EntryType | null;
      readonly favoritesOnly: boolean;
    }
  | { readonly type: "open_entry"; readonly entryId: string }
  | { readonly type: "open_draft"; readonly draftId: string }
  | { readonly type: "save_draft"; readonly draft: vault_domain_DraftPayload }
  | { readonly type: "discard_draft"; readonly draftId: string }
  | {
      readonly type: "save_draft_entry";
      readonly draft: vault_domain_DraftPayload;
      readonly intent: vault_domain_DraftSaveIntent;
      readonly acknowledgedServerVersion: number | null;
    }
  | { readonly type: "delete_entry"; readonly entryId: string }
  | {
      readonly type: "save_bank";
      readonly bankId: string | null;
      readonly name: string;
      readonly archived: boolean;
    }
  | { readonly type: "list_selectable_banks"; readonly currentCardBankId: string | null }
  | { readonly type: "generate_password"; readonly options: crypto_format_PasswordGenOptions }
  | { readonly type: "clear_password_preview" }
  | { readonly type: "set_lock_policy"; readonly policy: vault_domain_LockTimerPolicy }
  | { readonly type: "user_activity" }
  | { readonly type: "visibility_hidden" }
  | { readonly type: "visibility_visible" }
  | { readonly type: "check_sign_out" }
  | { readonly type: "sign_out"; readonly confirmDiscard: boolean }
  | { readonly type: "check_backup_password"; readonly password: string; readonly confirmPassword: string }
  | {
      readonly type: "export_backup_encrypted";
      readonly masterPassword?: string;
      readonly deviceAuthPrfOutputB64?: Base64Bytes;
      readonly environmentVerified?: boolean;
      readonly filePassword: string;
      readonly confirmFilePassword: string;
    }
  | {
      readonly type: "export_backup_plaintext";
      readonly masterPassword?: string;
      readonly deviceAuthPrfOutputB64?: Base64Bytes;
      readonly environmentVerified?: boolean;
      readonly plaintextWarningAccepted: boolean;
    }
  | { readonly type: "confirm_backup_saved" }
  | { readonly type: "inspect_backup"; readonly fileJson: string }
  | { readonly type: "validate_backup"; readonly fileJson: string; readonly filePassword?: string }
  | {
      readonly type: "restore_backup";
      readonly backup: backup_format_ValidatedBackup;
      readonly lossWarningAccepted: boolean;
      readonly masterPassword?: string;
    }
  | {
      readonly type: "reconfirm_restore";
      readonly currentContentRevision: number;
      readonly masterPassword?: string;
    }
  | { readonly type: "cancel_restore" }
  | { readonly type: "snooze_backup_reminder" }
  | { readonly type: "get_diagnostics" }
  | {
      readonly type: "card_ocr_scan";
      readonly width: number;
      readonly height: number;
      readonly rgbaBuffer: ArrayBuffer;
      readonly sideHint?: "front" | "back";
    }
  | { readonly type: "card_ocr_cancel" }
  | { readonly type: "card_ocr_clear_suggestion" }
  | {
      readonly type: "device_auth_start_enroll";
      readonly masterPassword: string;
      readonly environmentVerified: boolean;
      readonly pinRiskDisclosed: boolean;
    }
  | {
      readonly type: "device_auth_finish_enroll";
      readonly opId: number;
      readonly epoch: number;
      readonly ok: boolean;
      readonly credentialIdB64?: Base64Bytes;
      readonly prfSaltB64?: Base64Bytes;
      readonly prfOutputB64?: Base64Bytes;
      readonly environmentId?: string;
    }
  | { readonly type: "device_auth_disable" }
  | { readonly type: "device_auth_unlock_begin"; readonly environmentVerified: boolean }
  | {
      readonly type: "device_auth_unlock_complete";
      readonly prfOutputB64: Base64Bytes;
      readonly environmentVerified: boolean;
    }
  | {
      readonly type: "device_auth_export_begin";
      readonly environmentVerified: boolean;
      readonly mode: "encrypted" | "plaintext";
    };

export type WorkerMessage =
  | {
      readonly type: "state";
      readonly ready?: boolean;
      readonly online?: boolean;
      readonly state: ClientState;
      readonly unlocked: boolean;
      readonly privacyHidden: boolean;
      readonly backupCovered: boolean;
      readonly lockPolicy: vault_domain_LockTimerPolicy;
      readonly nextPollDelayMs: number;
      readonly notifications: readonly string[];
      readonly backupReminder: backup_format_BackupReminderDecision;
      readonly backupMeta: BackupReminderMeta;
      readonly hasPendingExportConfirm: boolean;
      readonly deviceAuthEnrolled: boolean;
      readonly kdfMs?: number;
      readonly kdfPeakMiB?: number;
      readonly items?: readonly vault_domain_EntryListItem[];
      readonly recents?: readonly vault_domain_EntryListItem[];
      readonly banks?: readonly vault_domain_IndexedBank[];
      readonly draftStatuses?: readonly vault_domain_DraftStatusItem[];
    }
  | {
      readonly type: "entry_detail";
      readonly entry: vault_domain_IndexedEntry;
      readonly bankName: string | null;
      readonly bankArchived: boolean;
      readonly safeUrl: string | null;
      readonly draft: vault_domain_DraftPayload | null;
      readonly conflict: vault_domain_DraftConflictStatus;
      readonly selectableBanks: readonly vault_domain_BankChoice[];
    }
  | {
      readonly type: "draft_detail";
      readonly draft: vault_domain_DraftPayload;
      readonly conflict: vault_domain_DraftConflictStatus;
      readonly selectableBanks: readonly vault_domain_BankChoice[];
    }
  | {
      readonly type: "selectable_banks";
      readonly banks: readonly vault_domain_BankChoice[];
    }
  | {
      readonly type: "save_result";
      readonly ok: boolean;
      readonly entryId?: string;
      readonly decision?: vault_domain_DraftSaveDecision;
      readonly txConflict?: "Outdated" | "Deleted" | "DraftAlreadyConsumed";
      readonly currentServerVersion?: number;
    }
  | {
      readonly type: "password_generated";
      readonly ok: boolean;
      readonly generated?: crypto_format_GeneratedPassword;
      readonly code?: string;
    }
  | {
      readonly type: "visibility_result";
      readonly action: vault_domain_LockTimerAction;
      readonly unlocked: boolean;
      readonly privacyHidden: boolean;
    }
  | {
      readonly type: "sign_out_check";
      readonly check: vault_domain_SignOutCheckResult;
    }
  | {
      readonly type: "backup_password_checked";
      readonly policy: crypto_format_PasswordPolicyResult;
      readonly matches: boolean;
    }
  | {
      readonly type: "backup_exported";
      readonly ok: boolean;
      readonly encrypted?: boolean;
      readonly fileJson?: string;
      readonly createdAt?: string;
      readonly entryCount?: number;
      readonly bankCount?: number;
      readonly code?: string;
    }
  | {
      readonly type: "backup_header";
      readonly header: backup_format_BackupHeaderInfo;
    }
  | {
      readonly type: "backup_validated";
      readonly ok: boolean;
      readonly backup?: backup_format_ValidatedBackup;
      readonly code?: string;
    }
  | {
      readonly type: "restore_result";
      readonly result: ValidatedRestoreResult;
    }
  | {
      readonly type: "diagnostics";
      readonly snapshot: DiagnosticsSnapshot;
    }
  | {
      readonly type: "card_ocr_suggestion";
      readonly suggestion: card_ocr_CardOcrSuggestion | null;
      readonly metrics?: { readonly inferenceMs: number; readonly peakWorkingBytes: number; readonly engineName: string };
    }
  | {
      readonly type: "device_auth_enroll_challenge";
      readonly ok: boolean;
      readonly opId?: number;
      readonly epoch?: number;
      readonly prfSaltB64?: Base64Bytes;
      readonly accountId?: string;
      readonly code?: string;
    }
  | {
      readonly type: "device_auth_enroll_result";
      readonly ok: boolean;
      readonly code?: string;
    }
  | {
      readonly type: "device_auth_unlock_challenge";
      readonly ok: boolean;
      readonly credentialIdB64?: Base64Bytes;
      readonly prfSaltB64?: Base64Bytes;
      readonly code?: string;
    }
  | {
      readonly type: "device_auth_export_challenge";
      readonly ok: boolean;
      readonly mode: "encrypted" | "plaintext";
      readonly credentialIdB64?: Base64Bytes;
      readonly prfSaltB64?: Base64Bytes;
      readonly code?: string;
    }
  | {
      readonly type: "error";
      readonly code: string;
    };

let core: ClientCore | null = null;
let runtime: VaultRuntime | null = null;
let kdfBytes: ArrayBuffer | null = null;
let currentAccountId = "";
let lastSearch: {
  searchText: string;
  typeFilter: vault_domain_EntryType | null;
  favoritesOnly: boolean;
} = { searchText: "", typeFilter: null, favoritesOnly: false };

let pollTimerId: ReturnType<typeof setTimeout> | null = null;
let idleTimerId: ReturnType<typeof setInterval> | null = null;

function stopTimers(): void {
  if (pollTimerId !== null) {
    clearTimeout(pollTimerId);
    pollTimerId = null;
  }
  if (idleTimerId !== null) {
    clearInterval(idleTimerId);
    idleTimerId = null;
  }
}

function scheduleNextPoll(): void {
  if (pollTimerId !== null) {
    clearTimeout(pollTimerId);
    pollTimerId = null;
  }
  if (!runtime || !runtime.isUnlockedInMemory()) return;
  const delay = runtime.getNextPollDelayMs();
  pollTimerId = setTimeout(async () => {
    pollTimerId = null;
    if (!runtime || !runtime.isUnlockedInMemory()) return;
    // A24: Poll tick NEVER resets the idle lock timer!
    runtime.pollTick();
    await runtime.whenIdle();
    await postFullView();
    scheduleNextPoll();
  }, delay);
}

function startTimers(): void {
  stopTimers();
  if (!runtime || !runtime.isUnlockedInMemory()) return;
  scheduleNextPoll();
  idleTimerId = setInterval(async () => {
    if (!runtime || !runtime.isUnlockedInMemory()) {
      stopTimers();
      return;
    }
    const action = runtime.checkIdleTimer();
    if (action === "LockIdleExpired" || action === "LockBackgroundExpired") {
      stopTimers();
      await runtime.whenIdle();
      await postFullView();
    }
  }, 5_000);
}

function postSnapshot(extra?: Partial<Extract<WorkerMessage, { type: "state" }>>): void {
  if (!runtime) return;
  const msg: WorkerMessage = {
    type: "state",
    state: runtime.getState(),
    unlocked: runtime.isUnlockedInMemory(),
    privacyHidden: runtime.isPrivacyHidden(),
    backupCovered: runtime.isBackupCovered(),
    lockPolicy: runtime.getLockPolicy(),
    nextPollDelayMs: runtime.getNextPollDelayMs(),
    notifications: runtime.notifications.slice(-10),
    backupReminder: runtime.evaluateBackupReminder(),
    backupMeta: runtime.getBackupMeta(),
    hasPendingExportConfirm: runtime.getPendingExportConfirmation() !== null,
    deviceAuthEnrolled: runtime.isDeviceAuthEnrolled(),
    ...extra,
  };
  self.postMessage(msg);
}

async function postFullView(extra?: Partial<Extract<WorkerMessage, { type: "state" }>>): Promise<void> {
  if (!runtime) return;
  if (!runtime.isUnlockedInMemory()) {
    stopTimers();
    postSnapshot({ items: [], recents: [], banks: [], draftStatuses: [], ...extra });
    return;
  }
  const searchRes = runtime.searchVault(lastSearch);
  const banks = runtime.listManagedBanks();
  const draftStatuses = await runtime.listDraftStatuses();
  postSnapshot({
    items: searchRes.items,
    recents: searchRes.recents,
    banks,
    draftStatuses,
    ...extra,
  });
}

self.onmessage = async (event: MessageEvent<WorkerCommand>) => {
  const cmd = event.data;
  try {
    if (cmd.type === "init") {
      stopTimers();
      const [coreResp, kdfResp] = await Promise.all([
        fetch(cmd.clientWasmUrl),
        fetch(cmd.kdfWasmUrl),
      ]);
      const [coreBuf, kdfBuf] = await Promise.all([
        coreResp.arrayBuffer(),
        kdfResp.arrayBuffer(),
      ]);
      kdfBytes = kdfBuf;
      core = await loadClientCore(coreBuf);
      currentAccountId = cmd.accountId;

      const store = new IdbAccountStore(cmd.accountId);
      const meta = await store.getMeta();
      const outbox = await store.readOutbox(1000);
      const outboxMaxSeq = outbox.reduce((m, r) => (r.seq > m ? r.seq : m), 0);

      const initialState: ClientState = {
        accountId: cmd.accountId,
        deviceAuthId: cmd.deviceAuthId,
        mode: meta.mode === "Unlocked" ? "Locked" : meta.mode,
        sessionEpoch: 1,
        generation: meta.generation,
        lastSeq: meta.lastSeq,
        latestSavedServerSeq: meta.latestSavedServerSeq,
        passwordVersion: 1,
        clientSyncVersion: 1,
        syncPausedUpdate: false,
        activeSyncOpId: null,
        pendingOp: meta.pendingOp?.ticket ?? null,
        serverCoveredSeq: 0,
        restoreBaselineSeq: 0,
        localExport: null,
        outboxCount: outbox.length,
        outboxMaxSeq,
        nextOpSeq: 1,
      };

      runtime = new VaultRuntime({
        core,
        store,
        apiBaseUrl: cmd.apiBaseUrl,
        bearerToken: cmd.bearerToken,
        initialState,
        initialPendingSignature: meta.pendingOp?.signature ?? null,
        onStateChange: () => postSnapshot(),
        onNotify: () => postSnapshot(),
        onOcrSuggestion: (suggestion, metrics) => {
          self.postMessage({
            type: "card_ocr_suggestion",
            suggestion,
            ...(metrics ? { metrics } : {}),
          } satisfies WorkerMessage);
        },
      });
      await runtime.setLockPolicy(await store.getLockPolicy());
      await runtime.hydrateDeviceAuthState();
      postSnapshot({ ready: true });
      return;
    }

    if (!runtime || !core || !kdfBytes) {
      self.postMessage({ type: "error", code: "WORKER_NOT_INITIALIZED" } satisfies WorkerMessage);
      return;
    }

    switch (cmd.type) {
      case "unlock": {
        const salt = new TextEncoder().encode(currentAccountId.slice(0, 16));
        const kdf = await deriveArgon2idDisposable(kdfBytes, cmd.password, salt, {
          memoryKib: cmd.memoryKib ?? 32768,
          iterations: 2,
          parallelism: 1,
        });
        const kekRes = core.deriveAccountKek(bytesToBase64(kdf.key), currentAccountId);
        kdf.key.fill(0);
        if (!kekRes.ok) {
          self.postMessage({ type: "error", code: "KDF_DERIVE_FAILED" } satisfies WorkerMessage);
          return;
        }
        runtime.unlockWithVaultKey(kekRes.value);
        await runtime.hydrateUnlockedCache();
        // A24: Check for remote changes on unlock
        runtime.triggerSync();
        await runtime.whenIdle();
        if (runtime.isUnlockedInMemory()) {
          startTimers();
        }
        await postFullView({
          kdfMs: Math.round(kdf.durationMs),
          kdfPeakMiB: Math.round((kdf.peakMemoryBytes / (1024 * 1024)) * 10) / 10,
        });
        return;
      }

      case "lock": {
        stopTimers();
        runtime.lock();
        await runtime.whenIdle();
        await postFullView();
        return;
      }

      case "set_online": {
        runtime.setOnline(cmd.online);
        if (cmd.online) {
          // A24: Check on reconnect (status-only if locked; full sync if unlocked)
          runtime.triggerSyncNow();
          await runtime.whenIdle();
          if (runtime.isUnlockedInMemory()) scheduleNextPoll();
        }
        await postFullView({ online: cmd.online });
        return;
      }

      case "sync_now": {
        runtime.triggerSyncNow();
        await runtime.whenIdle();
        if (runtime.isUnlockedInMemory()) scheduleNextPoll();
        await postFullView();
        return;
      }

      case "search": {
        lastSearch = {
          searchText: cmd.searchText,
          typeFilter: cmd.typeFilter,
          favoritesOnly: cmd.favoritesOnly,
        };
        await postFullView();
        return;
      }

      case "open_entry": {
        const detail = await runtime.openEntryDetail(cmd.entryId);
        if (!detail) {
          self.postMessage({ type: "error", code: "ENTRY_NOT_FOUND" } satisfies WorkerMessage);
          return;
        }
        const currentCardBankId =
          detail.entry.payload.entryType === "PaymentCard"
            ? (detail.entry.payload.card?.bankId ?? null)
            : null;
        const msg: WorkerMessage = {
          type: "entry_detail",
          entry: detail.entry,
          bankName: detail.bankName,
          bankArchived: detail.bankArchived,
          safeUrl: detail.safeUrl,
          draft: detail.draft,
          conflict: detail.conflict,
          selectableBanks: runtime.listSelectableBanks(currentCardBankId),
        };
        self.postMessage(msg);
        await postFullView();
        return;
      }

      case "open_draft": {
        const draft = runtime.getDecryptedDraft(cmd.draftId);
        if (!draft) {
          self.postMessage({ type: "error", code: "DRAFT_NOT_FOUND" } satisfies WorkerMessage);
          return;
        }
        const statuses = await runtime.listDraftStatuses();
        const found = statuses.find((s) => s.draftId === cmd.draftId);
        const cardBankId =
          draft.entry.entryType === "PaymentCard" ? (draft.entry.card?.bankId ?? null) : null;
        const msg: WorkerMessage = {
          type: "draft_detail",
          draft,
          conflict: found?.conflict ?? { kind: "Clean" },
          selectableBanks: runtime.listSelectableBanks(cardBankId),
        };
        self.postMessage(msg);
        return;
      }

      case "save_draft": {
        const res = await runtime.saveLocalDraft(cmd.draft);
        if (!res.ok) {
          self.postMessage({ type: "error", code: res.code } satisfies WorkerMessage);
          return;
        }
        await postFullView();
        return;
      }

      case "discard_draft": {
        await runtime.discardDraft(cmd.draftId);
        await postFullView();
        return;
      }

      case "save_draft_entry": {
        const res = await runtime.saveDraftEntry({
          draft: cmd.draft,
          intent: cmd.intent,
          acknowledgedServerVersion: cmd.acknowledgedServerVersion,
        });
        if (res.ok) {
          self.postMessage({
            type: "save_result",
            ok: true,
            entryId: res.entryId,
          } satisfies WorkerMessage);
        } else if ("decision" in res) {
          self.postMessage({
            type: "save_result",
            ok: false,
            decision: res.decision,
          } satisfies WorkerMessage);
        } else {
          self.postMessage({
            type: "save_result",
            ok: false,
            txConflict: res.txConflict,
            currentServerVersion: res.currentServerVersion,
          } satisfies WorkerMessage);
        }
        await postFullView();
        return;
      }

      case "delete_entry": {
        runtime.deleteEntry(cmd.entryId);
        await runtime.whenIdle();
        await postFullView();
        return;
      }

      case "save_bank": {
        const res = await runtime.saveBank({
          bankId: cmd.bankId,
          name: cmd.name,
          archived: cmd.archived,
        });
        if (!res.ok) {
          self.postMessage({ type: "error", code: res.code } satisfies WorkerMessage);
          return;
        }
        await postFullView();
        return;
      }

      case "list_selectable_banks": {
        self.postMessage({
          type: "selectable_banks",
          banks: runtime.listSelectableBanks(cmd.currentCardBankId),
        } satisfies WorkerMessage);
        return;
      }

      case "generate_password": {
        const res = runtime.generatePassword(cmd.options);
        if (res.ok) {
          self.postMessage({
            type: "password_generated",
            ok: true,
            generated: res.generated,
          } satisfies WorkerMessage);
        } else {
          self.postMessage({
            type: "password_generated",
            ok: false,
            code: res.code,
          } satisfies WorkerMessage);
        }
        return;
      }

      case "clear_password_preview": {
        runtime.clearPasswordGeneratorPreview();
        return;
      }

      case "set_lock_policy": {
        const res = await runtime.setLockPolicy(cmd.policy);
        if (!res.ok) {
          self.postMessage({ type: "error", code: res.code } satisfies WorkerMessage);
          return;
        }
        postSnapshot();
        return;
      }

      case "user_activity": {
        runtime.recordUserActivity();
        return;
      }

      case "visibility_hidden": {
        const action = runtime.onVisibilityHidden();
        if (action === "LockBackgroundExpired" || action === "LockIdleExpired") {
          stopTimers();
        }
        self.postMessage({
          type: "visibility_result",
          action,
          unlocked: runtime.isUnlockedInMemory(),
          privacyHidden: runtime.isPrivacyHidden(),
        } satisfies WorkerMessage);
        await postFullView();
        return;
      }

      case "visibility_visible": {
        const action = runtime.onVisibilityVisible();
        await runtime.whenIdle();
        if (action === "LockBackgroundExpired" || action === "LockIdleExpired") {
          stopTimers();
        } else if (runtime.isUnlockedInMemory()) {
          startTimers();
        }
        self.postMessage({
          type: "visibility_result",
          action,
          unlocked: runtime.isUnlockedInMemory(),
          privacyHidden: runtime.isPrivacyHidden(),
        } satisfies WorkerMessage);
        await postFullView();
        return;
      }

      case "check_sign_out": {
        const check = await runtime.checkSignOutLive();
        self.postMessage({ type: "sign_out_check", check } satisfies WorkerMessage);
        return;
      }

      case "sign_out": {
        const { state } = await runtime.signOutLive(cmd.confirmDiscard);
        if (state.mode === "SignedOut") {
          stopTimers();
        }
        await postFullView();
        return;
      }

      case "check_backup_password": {
        const policy = core.checkMasterPassword(cmd.password);
        self.postMessage({
          type: "backup_password_checked",
          policy,
          matches: cmd.password === cmd.confirmPassword,
        } satisfies WorkerMessage);
        return;
      }

      case "export_backup_encrypted": {
        let authOk = false;
        if (cmd.deviceAuthPrfOutputB64) {
          const daRes = await runtime.verifyDeviceAuthForExport({
            prfOutputB64: cmd.deviceAuthPrfOutputB64,
            environmentVerified: cmd.environmentVerified === true,
          });
          authOk = daRes.ok;
        } else if (cmd.masterPassword !== undefined) {
          authOk = await runtime.verifyFreshMasterPasswordOffline({
            password: cmd.masterPassword,
            kdfWasmSource: kdfBytes,
          });
        }
        if (!authOk) {
          self.postMessage({
            type: "backup_exported",
            ok: false,
            code: "fresh_auth_failed",
          } satisfies WorkerMessage);
          return;
        }
        const res = await runtime.exportEncryptedBackup({
          freshAuthVerified: true,
          filePassword: cmd.filePassword,
          confirmFilePassword: cmd.confirmFilePassword,
          kdfWasmSource: kdfBytes,
        });
        if (!res.ok) {
          self.postMessage({
            type: "backup_exported",
            ok: false,
            code: res.code,
          } satisfies WorkerMessage);
          return;
        }
        self.postMessage({
          type: "backup_exported",
          ok: true,
          encrypted: true,
          fileJson: res.exported.fileJson,
          createdAt: res.exported.createdAt,
          entryCount: res.exported.entryCount,
          bankCount: res.exported.bankCount,
        } satisfies WorkerMessage);
        await postFullView();
        return;
      }

      case "export_backup_plaintext": {
        let authOk = false;
        if (cmd.deviceAuthPrfOutputB64) {
          const daRes = await runtime.verifyDeviceAuthForExport({
            prfOutputB64: cmd.deviceAuthPrfOutputB64,
            environmentVerified: cmd.environmentVerified === true,
          });
          authOk = daRes.ok;
        } else if (cmd.masterPassword !== undefined) {
          authOk = await runtime.verifyFreshMasterPasswordOffline({
            password: cmd.masterPassword,
            kdfWasmSource: kdfBytes,
          });
        }
        if (!authOk) {
          self.postMessage({
            type: "backup_exported",
            ok: false,
            code: "fresh_auth_failed",
          } satisfies WorkerMessage);
          return;
        }
        const res = runtime.exportPlaintextBackup({
          freshAuthVerified: true,
          plaintextWarningAccepted: cmd.plaintextWarningAccepted,
        });
        if (!res.ok) {
          self.postMessage({
            type: "backup_exported",
            ok: false,
            code: res.code,
          } satisfies WorkerMessage);
          return;
        }
        self.postMessage({
          type: "backup_exported",
          ok: true,
          encrypted: false,
          fileJson: res.exported.fileJson,
          createdAt: res.exported.createdAt,
          entryCount: res.exported.entryCount,
          bankCount: res.exported.bankCount,
        } satisfies WorkerMessage);
        await postFullView();
        return;
      }

      case "confirm_backup_saved": {
        const res = await runtime.confirmSavedBackupExport();
        if (!res.ok) {
          self.postMessage({ type: "error", code: res.code } satisfies WorkerMessage);
          return;
        }
        await postFullView();
        return;
      }

      case "inspect_backup": {
        const header = runtime.inspectBackupHeader(cmd.fileJson);
        self.postMessage({ type: "backup_header", header } satisfies WorkerMessage);
        return;
      }

      case "validate_backup": {
        const res = await runtime.validateBackupOffline({
          fileJson: cmd.fileJson,
          filePassword: cmd.filePassword,
          kdfWasmSource: kdfBytes,
        });
        if (res.ok) {
          self.postMessage({
            type: "backup_validated",
            ok: true,
            backup: res.backup,
          } satisfies WorkerMessage);
        } else {
          self.postMessage({
            type: "backup_validated",
            ok: false,
            code: res.code,
          } satisfies WorkerMessage);
        }
        return;
      }

      case "restore_backup": {
        const result = await runtime.startRestoreFromValidatedBackup({
          backup: cmd.backup,
          lossWarningAccepted: cmd.lossWarningAccepted,
          currentPassword: cmd.masterPassword,
          kdfWasmSource: kdfBytes,
        });
        self.postMessage({ type: "restore_result", result } satisfies WorkerMessage);
        await postFullView();
        return;
      }

      case "reconfirm_restore": {
        const result = await runtime.reconfirmRestoreAfterRevisionChange({
          currentContentRevision: cmd.currentContentRevision,
          currentPassword: cmd.masterPassword,
          kdfWasmSource: kdfBytes,
        });
        self.postMessage({ type: "restore_result", result } satisfies WorkerMessage);
        await postFullView();
        return;
      }

      case "cancel_restore": {
        await runtime.cancelPendingRestore();
        await postFullView();
        return;
      }

      case "snooze_backup_reminder": {
        await runtime.snoozeBackupReminder();
        await postFullView();
        return;
      }

      case "get_diagnostics": {
        await runtime.refreshServiceHealth();
        await runtime.syncBackupMetaFromServer();
        const snapshot = await runtime.getDiagnosticsSnapshot();
        self.postMessage({ type: "diagnostics", snapshot } satisfies WorkerMessage);
        return;
      }

      case "card_ocr_scan": {
        const rgba = new Uint8ClampedArray(cmd.rgbaBuffer);
        runtime.startCardOcrScan({ width: cmd.width, height: cmd.height, rgba }, cmd.sideHint);
        await runtime.whenIdle();
        return;
      }

      case "card_ocr_cancel": {
        runtime.cancelCardOcrScan();
        await runtime.whenIdle();
        return;
      }

      case "card_ocr_clear_suggestion": {
        runtime.clearCardOcrSuggestion();
        return;
      }

      case "device_auth_start_enroll": {
        const res = await runtime.requestDeviceAuthEnroll({
          masterPassword: cmd.masterPassword,
          kdfWasmSource: kdfBytes,
          environmentVerified: cmd.environmentVerified,
          pinRiskDisclosed: cmd.pinRiskDisclosed,
        });
        if (res.ok) {
          self.postMessage({
            type: "device_auth_enroll_challenge",
            ok: true,
            opId: res.opId,
            epoch: res.epoch,
            prfSaltB64: res.prfSaltB64,
            accountId: currentAccountId,
          } satisfies WorkerMessage);
        } else {
          self.postMessage({
            type: "device_auth_enroll_challenge",
            ok: false,
            code: res.code,
          } satisfies WorkerMessage);
        }
        return;
      }

      case "device_auth_finish_enroll": {
        const res = await runtime.completeDeviceAuthEnroll({
          opId: cmd.opId,
          epoch: cmd.epoch,
          ok: cmd.ok,
          credentialIdB64: cmd.credentialIdB64,
          prfSaltB64: cmd.prfSaltB64,
          prfOutputB64: cmd.prfOutputB64,
          environmentId: cmd.environmentId,
        });
        self.postMessage({
          type: "device_auth_enroll_result",
          ok: res.ok,
          ...(!res.ok ? { code: res.code } : {}),
        } satisfies WorkerMessage);
        await postFullView();
        return;
      }

      case "device_auth_disable": {
        await runtime.disableDeviceAuth();
        await postFullView();
        return;
      }

      case "device_auth_unlock_begin": {
        const res = await runtime.getDeviceAuthChallenge("UnlockOffline", cmd.environmentVerified);
        if (res.ok) {
          self.postMessage({
            type: "device_auth_unlock_challenge",
            ok: true,
            credentialIdB64: res.credentialIdB64,
            prfSaltB64: res.prfSaltB64,
          } satisfies WorkerMessage);
        } else {
          self.postMessage({
            type: "device_auth_unlock_challenge",
            ok: false,
            code: res.code,
          } satisfies WorkerMessage);
        }
        return;
      }

      case "device_auth_unlock_complete": {
        const res = await runtime.unlockWithDeviceAuth({
          prfOutputB64: cmd.prfOutputB64,
          environmentVerified: cmd.environmentVerified,
        });
        if (!res.ok) {
          self.postMessage({ type: "error", code: res.code } satisfies WorkerMessage);
          return;
        }
        // A24: Check for remote changes on unlock (offline-safe if disconnected)
        runtime.triggerSync();
        await runtime.whenIdle();
        if (runtime.isUnlockedInMemory()) {
          startTimers();
        }
        await postFullView();
        return;
      }

      case "device_auth_export_begin": {
        const res = await runtime.getDeviceAuthChallenge("ExportBackup", cmd.environmentVerified);
        if (res.ok) {
          self.postMessage({
            type: "device_auth_export_challenge",
            ok: true,
            mode: cmd.mode,
            credentialIdB64: res.credentialIdB64,
            prfSaltB64: res.prfSaltB64,
          } satisfies WorkerMessage);
        } else {
          self.postMessage({
            type: "device_auth_export_challenge",
            ok: false,
            mode: cmd.mode,
            code: res.code,
          } satisfies WorkerMessage);
        }
        return;
      }
    }
  } catch {
    self.postMessage({ type: "error", code: "WORKER_OPERATION_FAILED" } satisfies WorkerMessage);
  }
};
