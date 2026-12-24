/// <reference lib="webworker" />
import { InitialLoadGate, isInitialLoad, runInitialLoad } from "./initialLoad.ts";
import {
  base64ToBytes,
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
  type protocol_EncryptedEnvelope,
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
import { DisposableWorkerCardOcrEngine } from "../adapters/cardOcr.ts";
import { IdbAccountStore, type BackupReminderMeta, type UnlockProfile } from "../adapters/idb.ts";
import { deriveArgon2idDisposable } from "../adapters/kdf.ts";
import {
  VaultRuntime,
  type DiagnosticsSnapshot,
  type TagSummary,
  type ValidatedRestoreResult,
} from "./vaultRuntime.ts";
import type { ClearCandidate, ClearFilter, ClearResult } from "../clearFilter.ts";

/**
 * Dedicated Web Worker hosting synchronous ClientCore.wasm + disposable ak0_wasm_kdf.wasm (A1).
 * Keeps all vault key material, decrypted search index, drafts, and plaintext encryption
 * inside the worker isolate; runs A24 60s polling and wall-clock idle lock checks.
 */

import type { AccessRequest, AccessResult } from "../access.ts";

export type WorkerCommand =
  | { readonly type: "access"; readonly requestId: number; readonly epoch: number; readonly request: AccessRequest }
  | {
      readonly type: "init";
      readonly online?: boolean;
      readonly isAdmin?: boolean;
      readonly apiBaseUrl: string;
      readonly accountId: string;
      readonly deviceAuthId: string;
      readonly bearerToken: string;
      readonly clientWasmUrl: string;
      readonly kdfWasmUrl: string;
      readonly kdfSalt?: Base64Bytes;
      readonly kdfMemoryKib?: number;
      readonly kdfIterations?: number;
      readonly kdfParallelism?: number;
      readonly passwordVersion?: number;
      readonly wrappedVaultKey?: protocol_EncryptedEnvelope;
    }
  | {
      readonly type: "register_with_invite";
      readonly apiBaseUrl: string;
      readonly inviteToken: string;
      readonly username: string;
      readonly password: string;
      readonly deviceLabel: string;
      readonly clientWasmUrl: string;
      readonly kdfWasmUrl: string;
    }
  | {
      readonly type: "online_sign_in";
      readonly apiBaseUrl: string;
      readonly username: string;
      readonly password: string;
      readonly deviceLabel: string;
      readonly clientWasmUrl: string;
      readonly kdfWasmUrl: string;
      /** B1: accountId of an already admitted (fully loaded) local profile, if any. */
      readonly existingAccountId?: string;
    }
  | { readonly type: "unlock"; readonly password: string; readonly memoryKib?: number }
  | { readonly type: "change_password"; readonly requestId: number; readonly currentPassword: string;
      readonly newPassword: string; readonly confirmPassword: string }
  | { readonly type: "lock"; readonly requestId?: number }
  | { readonly type: "set_online"; readonly online: boolean }
  | { readonly type: "sync_now" }
  | {
      readonly type: "search";
      readonly searchText: string;
      readonly typeFilter: vault_domain_EntryType | null;
      readonly favoritesOnly: boolean;
      readonly tagFilter: readonly string[];
    }
  | { readonly type: "open_entry"; readonly entryId: string; readonly refreshId?: number }
  | { readonly type: "set_favorite"; readonly requestId: number; readonly entryId: string; readonly favorite: boolean;
      readonly epoch: number; readonly generation: number }
  | { readonly type: "set_entry_tags"; readonly requestId: number; readonly entryId: string; readonly tagIds: readonly string[] }
  | { readonly type: "save_tag"; readonly requestId: number; readonly tagId: string | null; readonly name: string; readonly merge: boolean }
  | { readonly type: "delete_tag"; readonly requestId: number; readonly tagId: string }
  | { readonly type: "open_draft"; readonly draftId: string }
  | { readonly type: "save_draft"; readonly draft: vault_domain_DraftPayload; readonly requestId: number }
  | { readonly type: "discard_draft"; readonly draftId: string }
  | {
      readonly type: "save_draft_entry";
      readonly requestId: number;
      readonly draft: vault_domain_DraftPayload;
      readonly intent: vault_domain_DraftSaveIntent;
      readonly acknowledgedServerVersion: number | null;
    }
  | { readonly type: "delete_entry"; readonly requestId: number; readonly entryId: string; readonly expectedChangeSeq: number; readonly hasDraft: boolean }
  | { readonly type: "delete_bank"; readonly requestId: number; readonly bankId: string; readonly expectedChangeSeq: number }
  | {
      readonly type: "save_bank";
      readonly requestId: number;
      readonly bankId: string | null;
      readonly name: string;
      readonly archived: boolean;
    }
  | { readonly type: "list_selectable_banks"; readonly currentCardBankId: string | null }
  | { readonly type: "generate_password"; readonly options: crypto_format_PasswordGenOptions }
  | { readonly type: "clear_password_preview" }
  | { readonly type: "set_lock_policy"; readonly requestId: number; readonly policy: vault_domain_LockTimerPolicy }
  | { readonly type: "user_activity" }
  | { readonly type: "visibility_hidden" }
  | { readonly type: "visibility_visible" }
  | { readonly type: "check_sign_out" }
  | { readonly type: "sign_out"; readonly confirmDiscard: boolean }
  | { readonly type: "check_backup_password"; readonly panelId: number; readonly password: string; readonly confirmPassword: string }
  | {
      readonly type: "export_backup_encrypted";
      readonly panelId: number;
      readonly masterPassword?: string;
      readonly deviceAuthPrfOutputB64?: Base64Bytes;
      readonly environmentVerified?: boolean;
      readonly filePassword: string;
      readonly confirmFilePassword: string;
    }
  | {
      readonly type: "export_backup_plaintext";
      readonly panelId: number;
      readonly masterPassword?: string;
      readonly deviceAuthPrfOutputB64?: Base64Bytes;
      readonly environmentVerified?: boolean;
      readonly plaintextWarningAccepted: boolean;
    }
  | { readonly type: "confirm_backup_saved"; readonly panelId: number; readonly exportId: number }
  | { readonly type: "list_clear"; readonly panelId: number }
  | { readonly type: "clear_entries"; readonly panelId: number; readonly entryIds: readonly string[]; readonly filter: ClearFilter;
      readonly masterPassword: string }
  | { readonly type: "inspect_backup"; readonly panelId: number; readonly fileJson: string }
  | { readonly type: "validate_backup"; readonly panelId: number; readonly fileJson: string; readonly filePassword?: string }
  | {
      readonly type: "restore_backup";
      readonly panelId: number;
      readonly backup: backup_format_ValidatedBackup;
      readonly lossWarningAccepted: boolean;
      readonly masterPassword?: string;
    }
  | {
      readonly type: "reconfirm_restore";
      readonly panelId: number;
      readonly currentContentRevision: number;
      readonly masterPassword?: string;
    }
  | { readonly type: "cancel_restore" }
  | { readonly type: "snooze_backup_reminder" }
  | { readonly type: "get_diagnostics"; readonly requestId: number }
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
      readonly requestId: number;
      readonly masterPassword: string;
      readonly environmentVerified: boolean;
      readonly pinRiskDisclosed: boolean;
    }
  | {
      readonly type: "device_auth_finish_enroll";
      readonly requestId: number;
      readonly opId: number;
      readonly epoch: number;
      readonly ok: boolean;
      readonly credentialIdB64?: Base64Bytes;
      readonly prfSaltB64?: Base64Bytes;
      readonly prfOutputB64?: Base64Bytes;
      readonly environmentId?: string;
    }
  | { readonly type: "device_auth_disable" }
  | { readonly type: "device_auth_unlock_begin"; readonly requestId: number; readonly environmentVerified: boolean }
  | {
      readonly type: "device_auth_unlock_complete";
      readonly prfOutputB64: Base64Bytes;
      readonly environmentVerified: boolean;
    }
  | {
      readonly type: "device_auth_export_begin";
      readonly panelId: number;
      readonly environmentVerified: boolean;
      readonly mode: "encrypted" | "plaintext";
    }
  | {
      readonly type: "msecure_preview";
      readonly requestId: number;
      readonly csvText: string;
      readonly fileName?: string;
    }
  | {
      readonly type: "msecure_commit";
      readonly requestId: number;
      readonly sessionId: string;
      readonly selectedIds: readonly string[];
    }
  | { readonly type: "msecure_cancel"; readonly sessionId?: string };

export type WorkerMessage =
  | { readonly type: "backup_confirmation"; readonly panelId: number; readonly exportId: number;
      readonly ok: boolean; readonly meta?: BackupReminderMeta; readonly code?: string }
  | { readonly type: "access_result"; readonly requestId: number; readonly result: AccessResult }
  | { readonly type: "restart_locked"; readonly requestId: number; readonly ok: boolean }
  | { readonly type: "automatic_lock"; readonly epoch: number; readonly onReturn: boolean }
  | { readonly type: "lock_policy_result"; readonly requestId: number; readonly ok: boolean }
  | { readonly type: "password_result"; readonly requestId: number; readonly ok: boolean; readonly code?: string;
      readonly quickUnlockDisabled?: boolean; readonly profile?: UnlockProfile }
  | { readonly type: "mutation_result"; readonly requestId: number; readonly ok: boolean; readonly code?: string }
  | {
      readonly type: "msecure_preview_result";
      readonly requestId: number;
      readonly ok: boolean;
      readonly sessionId?: string;
      readonly summary?: import("../adapters/msecureImport.ts").MsecurePreviewSummary;
      readonly code?: string;
    }
  | {
      readonly type: "msecure_commit_progress";
      readonly requestId: number;
      readonly done: number;
      readonly total: number;
    }
  | {
      readonly type: "msecure_commit_result";
      readonly requestId: number;
      readonly ok: boolean;
      readonly imported: number;
      readonly skipped: number;
      readonly failed: number;
      readonly remaining: number;
      readonly banksCreated?: number;
      readonly failedTitles?: readonly string[];
      readonly cancelled: boolean;
      readonly stoppedByLock: boolean;
      readonly code?: string;
    }
  | {
      readonly type: "state";
      readonly isAdmin?: boolean;
      readonly ready?: boolean;
      readonly online?: boolean;
      readonly state: ClientState;
      readonly unlocked: boolean;
      readonly privacyHidden: boolean;
      readonly backupCovered: boolean;
      readonly lockPolicy: vault_domain_LockTimerPolicy;
      readonly nextPollDelayMs: number;
      readonly sync: ReturnType<VaultRuntime["getSyncProgress"]>;
      readonly notifications: readonly string[];
      readonly backupReminder: backup_format_BackupReminderDecision;
      readonly backupMeta: BackupReminderMeta;
      readonly pendingExportId: number | null;
      readonly totalEntries?: number;
      readonly deviceAuthEnrolled: boolean;
      readonly kdfMs?: number;
      readonly kdfPeakMiB?: number;
      readonly items?: readonly vault_domain_EntryListItem[];
      readonly recents?: readonly vault_domain_EntryListItem[];
      readonly banks?: readonly vault_domain_IndexedBank[];
      readonly tags?: readonly TagSummary[];
      readonly draftStatuses?: readonly (vault_domain_DraftStatusItem & { readonly title: string })[];
    }
  | {
      readonly type: "entry_detail";
      readonly refreshId?: number;
      readonly epoch: number;
      readonly generation: number;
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
      readonly type: "tag_result";
      readonly requestId: number;
      readonly ok: boolean;
      readonly tagId?: string;
      readonly code?: string;
      readonly tags: readonly TagSummary[];
    }
  | {
      readonly type: "selectable_banks";
      readonly banks: readonly vault_domain_BankChoice[];
    }
  | { readonly type: "draft_saved"; readonly requestId: number; readonly error?: string }
  | {
      readonly type: "save_result";
      readonly requestId: number;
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
      readonly panelId: number;
      readonly policy: crypto_format_PasswordPolicyResult;
      readonly matches: boolean;
    }
  | {
      readonly type: "backup_exported";
      readonly exportId?: number;
      readonly panelId: number;
      readonly ok: boolean;
      readonly encrypted?: boolean;
      readonly fileJson?: string;
      readonly createdAt?: string;
      readonly entryCount?: number;
      readonly bankCount?: number;
      readonly code?: string;
    }
  | { readonly type: "clear_list"; readonly panelId: number; readonly entries: readonly ClearCandidate[]; readonly tags: readonly TagSummary[] }
  | { readonly type: "clear_result"; readonly panelId: number; readonly result: ClearResult }
  | {
      readonly type: "backup_header";
      readonly panelId: number;
      readonly header: backup_format_BackupHeaderInfo;
    }
  | {
      readonly type: "backup_validated";
      readonly panelId: number;
      readonly ok: boolean;
      readonly backup?: backup_format_ValidatedBackup;
      readonly code?: string;
    }
  | {
      readonly type: "restore_result";
      readonly panelId: number;
      readonly result: ValidatedRestoreResult;
    }
  | {
      readonly type: "diagnostics";
      readonly requestId: number;
      readonly snapshot: DiagnosticsSnapshot;
    }
  | {
      readonly type: "card_ocr_suggestion";
      readonly suggestion: card_ocr_CardOcrSuggestion | null;
      readonly metrics?: { readonly inferenceMs: number; readonly peakWorkingBytes: number; readonly engineName: string };
    }
  | {
      readonly type: "card_ocr_status";
      readonly status: "idle" | "running" | "ready" | "empty" | "failed" | "cancelled";
    }
  | {
      readonly type: "device_auth_enroll_challenge";
      readonly requestId: number;
      readonly ok: boolean;
      readonly opId?: number;
      readonly epoch?: number;
      readonly prfSaltB64?: Base64Bytes;
      readonly accountId?: string;
      readonly code?: string;
    }
  | {
      readonly type: "device_auth_enroll_result";
      readonly requestId: number;
      readonly ok: boolean;
      readonly code?: string;
    }
  | {
      readonly type: "device_auth_unlock_challenge";
      readonly requestId: number;
      readonly ok: boolean;
      readonly credentialIdB64?: Base64Bytes;
      readonly prfSaltB64?: Base64Bytes;
      readonly code?: string;
    }
  | {
      readonly type: "device_auth_export_challenge";
      readonly panelId: number;
      readonly ok: boolean;
      readonly mode: "encrypted" | "plaintext";
      readonly credentialIdB64?: Base64Bytes;
      readonly prfSaltB64?: Base64Bytes;
      readonly code?: string;
    }
  | {
      readonly type: "auth_completed";
      readonly isAdmin?: boolean;
      readonly accountId: string;
      readonly username: string;
      readonly deviceAuthId: string;
      readonly apiBaseUrl: string;
      readonly bearerToken: string;
      readonly kdfSalt: Base64Bytes;
      readonly kdfMemoryKib: number;
      readonly kdfIterations: number;
      readonly kdfParallelism: number;
      readonly passwordVersion: number;
      readonly wrappedVaultKey: protocol_EncryptedEnvelope;
    }
  | {
      readonly type: "error";
      readonly code: string;
    };

let core: ClientCore | null = null;
let runtime: VaultRuntime | null = null;
let lastExportRequest = 0;
const issuedExports = new WeakMap<object, number>();
const initialLoadGate = new InitialLoadGate();
let kdfBytes: ArrayBuffer | null = null;
let currentAccountId = "";
let currentKdfConfig: {
  readonly saltB64: Base64Bytes;
  readonly memoryKib: number;
  readonly iterations: number;
  readonly parallelism: number;
  readonly wrappedVaultKey: protocol_EncryptedEnvelope;
} | null = null;

function kdfConfig(profile: UnlockProfile) {
  return {
    saltB64: profile.kdfSalt, memoryKib: profile.kdfMemoryKib, iterations: profile.kdfIterations,
    parallelism: profile.kdfParallelism, wrappedVaultKey: profile.wrappedVaultKey,
  };
}

async function ensureWasmLoaded(clientWasmUrl: string, kdfWasmUrl: string): Promise<{ core: ClientCore; kdfBytes: ArrayBuffer }> {
  if (!core || !kdfBytes) {
    const [coreResp, kdfResp] = await Promise.all([
      fetch(clientWasmUrl),
      fetch(kdfWasmUrl),
    ]);
    const [coreBuf, kdfBuf] = await Promise.all([
      coreResp.arrayBuffer(),
      kdfResp.arrayBuffer(),
    ]);
    kdfBytes = kdfBuf;
    core = await loadClientCore(coreBuf);
  }
  return { core, kdfBytes };
}
let lastSearch: {
  searchText: string;
  typeFilter: vault_domain_EntryType | null;
  favoritesOnly: boolean;
  tagFilter: readonly string[];
} = { searchText: "", typeFilter: null, favoritesOnly: false, tagFilter: [] };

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

/** A separate task, so a save waiting for the current batch does not wait for the whole queue. */
function sendNextBatch(owner: VaultRuntime): void {
  const { sessionEpoch } = owner.getState();
  setTimeout(async () => {
    const current = () => owner === runtime && owner.isUnlockedInMemory() && owner.getState().sessionEpoch === sessionEpoch;
    if (!current()) return;
    try {
      owner.triggerSync();
      await owner.whenIdle();
      if (current()) await postFullView();
    } catch {
      if (current()) self.postMessage({ type: "error", code: "local_storage_error" } satisfies WorkerMessage);
    }
  }, 0);
}

function scheduleNextPoll(): void {
  if (pollTimerId !== null) {
    clearTimeout(pollTimerId);
    pollTimerId = null;
  }
  const owner = runtime;
  if (!owner || !initialLoadGate.mayPublish(owner)) return;
  const { mode, sessionEpoch } = owner.getState();
  if (mode === "SignedOut" || mode === "Wiping" || mode === "RequiresOnlineSignIn") return;
  // AK0 keeps ordinary transfers behind unlock. A locked poll can only check
  // access, or resolve an already submitted operation (A10/A17/A43).
  const timer = setTimeout(async () => {
    if (timer !== pollTimerId || owner !== runtime) return;
    pollTimerId = null;
    try {
      if (owner.getState().sessionEpoch !== sessionEpoch) return;
      if (!reportExpiry(owner.checkIdleTimer())) owner.pollTick();
      await owner.whenIdle();
      if (owner === runtime) await postFullView();
    } catch {
      if (owner === runtime && owner.getState().sessionEpoch === sessionEpoch) {
        self.postMessage({ type: "error", code: "local_storage_error" } satisfies WorkerMessage);
      }
    } finally {
      if (owner === runtime && pollTimerId === null) scheduleNextPoll();
    }
  }, owner.getNextPollDelayMs());
  pollTimerId = timer;
}

function reportExpiry(action: vault_domain_LockTimerAction, onReturn = false): boolean {
  if (!runtime || (action !== "LockIdleExpired" && action !== "LockBackgroundExpired")) return false;
  stopTimers();
  self.postMessage({ type: "automatic_lock", epoch: runtime.getState().sessionEpoch, onReturn } satisfies WorkerMessage);
  return true;
}

function startTimers(): void {
  stopTimers();
  if (!runtime || !runtime.isUnlockedInMemory()) return;
  scheduleNextPoll();
  idleTimerId = setInterval(async () => {
    if (!runtime || !runtime.isUnlockedInMemory()) {
      stopTimers();
      scheduleNextPoll();
      return;
    }
    if (reportExpiry(runtime.checkIdleTimer())) await postFullView();
  }, 1_000);
}

function postSnapshot(extra?: Partial<Extract<WorkerMessage, { type: "state" }>>): void {
  if (!runtime || !initialLoadGate.mayPublish(runtime)) return;
  const profile = runtime.getUnlockProfile();
  if (profile) currentKdfConfig = kdfConfig(profile);
  if (!runtime.isUnlockedInMemory()) {
    lastSearch = { searchText: "", typeFilter: null, favoritesOnly: false, tagFilter: [] };
  }
  const pendingExport = runtime.getPendingExportConfirmation();
  const msg: WorkerMessage = {
    type: "state",
    state: runtime.getState(),
    isAdmin: runtime.adminRole,
    unlocked: runtime.isUnlockedInMemory() && (runtime.getState().mode === "Unlocked" || runtime.getState().mode === "RestoreReadOnly"),
    privacyHidden: runtime.isPrivacyHidden(),
    backupCovered: runtime.isBackupCovered(),
    lockPolicy: runtime.getLockPolicy(),
    nextPollDelayMs: runtime.getNextPollDelayMs(),
    sync: runtime.getSyncProgress(),
    notifications: runtime.notifications.slice(-10),
    backupReminder: runtime.evaluateBackupReminder(),
    backupMeta: runtime.getBackupMeta(),
    pendingExportId: pendingExport ? issuedExports.get(pendingExport) ?? null : null,
    deviceAuthEnrolled: runtime.isDeviceAuthEnrolled(),
    ...extra,
  };
  self.postMessage(msg);
}

async function postFullView(extra?: Partial<Extract<WorkerMessage, { type: "state" }>>): Promise<void> {
  if (!runtime || !initialLoadGate.mayPublish(runtime)) return;
  if (!runtime.isUnlockedInMemory()) {
    stopTimers();
    scheduleNextPoll();
    postSnapshot({ items: [], recents: [], banks: [], tags: [], draftStatuses: [], ...extra });
    return;
  }
  const owner = runtime;
  const epoch = owner.getState().sessionEpoch;
  const query = lastSearch;
  const drafts = await owner.listDraftStatuses();
  if (owner !== runtime || !owner.isUnlockedInMemory() || owner.getState().sessionEpoch !== epoch || query !== lastSearch) return;
  const draftStatuses = drafts.map((draft) => ({
    ...draft, title: owner.getDecryptedDraft(draft.draftId)?.entry.title ?? "",
  }));
  const searchRes = owner.searchVault(query);
  const banks = owner.listManagedBanks();
  postSnapshot({
    totalEntries: query.searchText || query.typeFilter || query.favoritesOnly || query.tagFilter.length ? owner.searchVault().items.length : searchRes.items.length,
    items: searchRes.items,
    recents: searchRes.recents,
    banks,
    tags: owner.listTags(),
    draftStatuses,
    ...extra,
  });
}

// Only an admitted, hydrated copy can open ahead of sync. The worker keeps
// receiving commands while this handler waits for the background refresh.
async function showUnlockedVault(
  owner: VaultRuntime,
  epoch: number,
  extra?: Parameters<typeof postFullView>[0],
): Promise<void> {
  const current = () => runtime === owner && owner.getState().sessionEpoch === epoch &&
    owner.isUnlockedInMemory() && initialLoadGate.mayPublish(owner);
  if (!current()) return;
  startTimers();
  const localReady = owner.getState().mode === "Unlocked" && owner.getBackupMeta().loadingRestoreCount == null;
  if (localReady) {
    await postFullView(extra);
    if (!current()) return;
  }
  owner.triggerSync();
  await owner.whenIdle();
  if (!current()) return;
  scheduleNextPoll(); // Use the resulting backoff without resetting the idle timer.
  await postFullView(localReady ? undefined : extra);
}

self.onmessage = async (event: MessageEvent<WorkerCommand>) => {
  const cmd = event.data;
  try {
    if (cmd.type === "register_with_invite") {
      stopTimers();
      initialLoadGate.clear();
      const { core: loadedCore, kdfBytes: loadedKdf } = await ensureWasmLoaded(
        cmd.clientWasmUrl,
        cmd.kdfWasmUrl,
      );
      const pwPolicy = loadedCore.checkMasterPassword(cmd.password);
      if (!pwPolicy.ok) {
        self.postMessage({
          type: "error",
          code: pwPolicy.isBlocklisted ? "password_blocklisted" : "password_policy_failed",
        } satisfies WorkerMessage);
        return;
      }
      const acctRes = loadedCore.generateNewUuid();
      const vkRes = loadedCore.generateNewVaultKey();
      const saltRes = loadedCore.generateNewKdfSalt();
      if (!acctRes.ok || !vkRes.ok || !saltRes.ok) {
        self.postMessage({ type: "error", code: "RNG_FAILED" } satisfies WorkerMessage);
        return;
      }
      const accountId = acctRes.value;
      const kdfMemoryKib = 32768;
      const kdfIterations = 3;
      const kdfParallelism = 1;
      const kdf = await deriveArgon2idDisposable(
        loadedKdf,
        cmd.password,
        base64ToBytes(saltRes.value),
        { memoryKib: kdfMemoryKib, iterations: kdfIterations, parallelism: kdfParallelism },
      );
      const kdfB64 = bytesToBase64(kdf.key);
      kdf.key.fill(0);
      const kekRes = loadedCore.deriveAccountKek(kdfB64, accountId);
      const authRes = loadedCore.deriveAccountAuthVerifier(kdfB64, accountId);
      if (!kekRes.ok || !authRes.ok) {
        self.postMessage({ type: "error", code: "KDF_DERIVE_FAILED" } satisfies WorkerMessage);
        return;
      }
      const wrappedRes = loadedCore.wrapAccountVaultKey(kekRes.value, accountId, 1, vkRes.value);
      if (!wrappedRes.ok) {
        self.postMessage({ type: "error", code: "WRAP_FAILED" } satisfies WorkerMessage);
        return;
      }
      const apiBaseUrl = cmd.apiBaseUrl.replace(/\/+$/, "");
      const regResp = await fetch(`${apiBaseUrl}/api/auth/register`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          token: cmd.inviteToken.trim(),
          accountId,
          username: cmd.username.trim(),
          kdfSalt: saltRes.value,
          kdfMemoryKib,
          kdfIterations,
          kdfParallelism,
          authVerifier: authRes.value,
          wrappedVaultKey: wrappedRes.value,
          deviceLabel: cmd.deviceLabel,
        }),
      });
      const regBody = (await regResp.json().catch(() => ({}))) as {
        isAdmin?: boolean;
        code?: string;
        accountId?: string;
        username?: string;
        deviceAuthId?: string;
        token?: string;
        passwordVersion?: number;
      };
      if (!regResp.ok || !regBody.deviceAuthId || !regBody.token || !regBody.accountId) {
        self.postMessage({
          type: "error",
          code: regBody.code ?? `REGISTER_FAILED_${regResp.status}`,
        } satisfies WorkerMessage);
        return;
      }
      currentAccountId = regBody.accountId;
      currentKdfConfig = {
        saltB64: saltRes.value,
        memoryKib: kdfMemoryKib,
        iterations: kdfIterations,
        parallelism: kdfParallelism,
        wrappedVaultKey: wrappedRes.value,
      };
      const store = new IdbAccountStore(currentAccountId);
      const initialState: ClientState = {
        accountId: currentAccountId,
        deviceAuthId: regBody.deviceAuthId,
        mode: "Locked",
        sessionEpoch: 1,
        generation: 1,
        lastSeq: 0,
        latestSavedServerSeq: 0,
        passwordVersion: regBody.passwordVersion ?? 1,
        clientSyncVersion: 2,
        syncPausedUpdate: false,
        activeSyncOpId: null,
        pendingOp: null,
        serverCoveredSeq: 0,
        restoreBaselineSeq: 0,
        localExport: null,
        outboxCount: 0,
        outboxMaxSeq: 0,
        nextOpSeq: 1,
      };
      runtime = new VaultRuntime({
        core: loadedCore,
        store,
        apiBaseUrl,
        bearerToken: regBody.token,
        initialState,
        ocrEngine: new DisposableWorkerCardOcrEngine(),
        onStateChange: () => postSnapshot(),
        onMoreToSend: sendNextBatch,
        onNotify: () => postSnapshot(),
        onOcrSuggestion: (suggestion, metrics) => {
          self.postMessage({
            type: "card_ocr_suggestion",
            suggestion,
            ...(metrics ? { metrics } : {}),
          } satisfies WorkerMessage);
        },
        onOcrStatus: (status) => {
          self.postMessage({ type: "card_ocr_status", status } satisfies WorkerMessage);
        },
      });
      runtime.localKdfSaltB64 = saltRes.value;
      runtime.localKdfParams = { memoryKib: kdfMemoryKib, iterations: kdfIterations, parallelism: kdfParallelism };
      runtime.adminRole = regBody.isAdmin;
      runtime.localWrappedVaultKey = wrappedRes.value;
      runtime.unlockWithVaultKey(vkRes.value);
      await runtime.hydrateUnlockedCache();
      await runtime.hydrateDeviceAuthState();
      startTimers();
      self.postMessage({
        type: "auth_completed",
        accountId: currentAccountId,
        username: regBody.username ?? cmd.username.trim(),
        isAdmin: runtime.adminRole,
        deviceAuthId: regBody.deviceAuthId,
        apiBaseUrl,
        bearerToken: regBody.token,
        kdfSalt: saltRes.value,
        kdfMemoryKib,
        kdfIterations,
        kdfParallelism,
        passwordVersion: regBody.passwordVersion ?? 1,
        wrappedVaultKey: wrappedRes.value,
      } satisfies WorkerMessage);
      await postFullView({
        ready: true,
        kdfMs: Math.round(kdf.durationMs),
        kdfPeakMiB: Math.round((kdf.peakMemoryBytes / (1024 * 1024)) * 10) / 10,
      });
      return;
    }

    if (cmd.type === "online_sign_in") {
      if (runtime?.getState().pendingOp?.opKind === "PasswordChange") {
        self.postMessage({ type: "error", code: "password_change_unknown_locked" } satisfies WorkerMessage);
        return;
      }
      stopTimers();
      const { core: loadedCore, kdfBytes: loadedKdf } = await ensureWasmLoaded(
        cmd.clientWasmUrl,
        cmd.kdfWasmUrl,
      );
      const apiBaseUrl = cmd.apiBaseUrl.replace(/\/+$/, "");
      const paramsResp = await fetch(`${apiBaseUrl}/api/auth/kdf-params`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ username: cmd.username.trim() }),
      });
      const paramsBody = (await paramsResp.json().catch(() => ({}))) as {
        code?: string;
        accountId?: string;
        kdfSalt?: Base64Bytes;
        kdfMemoryKib?: number;
        kdfIterations?: number;
        kdfParallelism?: number;
        passwordVersion?: number;
      };
      if (!paramsResp.ok || !paramsBody.accountId || !paramsBody.kdfSalt) {
        self.postMessage({
          type: "error",
          code: paramsBody.code ?? `SIGNIN_PARAMS_FAILED_${paramsResp.status}`,
        } satisfies WorkerMessage);
        return;
      }
      const kdfMemoryKib = paramsBody.kdfMemoryKib ?? 32768;
      const kdfIterations = paramsBody.kdfIterations ?? 3;
      const kdfParallelism = paramsBody.kdfParallelism ?? 1;
      const kdf = await deriveArgon2idDisposable(
        loadedKdf,
        cmd.password,
        base64ToBytes(paramsBody.kdfSalt),
        { memoryKib: kdfMemoryKib, iterations: kdfIterations, parallelism: kdfParallelism },
      );
      const kdfB64 = bytesToBase64(kdf.key);
      kdf.key.fill(0);
      const kekRes = loadedCore.deriveAccountKek(kdfB64, paramsBody.accountId);
      const authRes = loadedCore.deriveAccountAuthVerifier(kdfB64, paramsBody.accountId);
      if (!kekRes.ok || !authRes.ok) {
        self.postMessage({ type: "error", code: "KDF_DERIVE_FAILED" } satisfies WorkerMessage);
        return;
      }
      const loginResp = await fetch(`${apiBaseUrl}/api/auth/login`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          accountId: paramsBody.accountId,
          authVerifier: authRes.value,
          deviceLabel: cmd.deviceLabel,
        }),
      });
      const loginBody = (await loginResp.json().catch(() => ({}))) as {
        isAdmin?: boolean;
        code?: string;
        accountId?: string;
        username?: string;
        deviceAuthId?: string;
        token?: string;
        activeGeneration?: number;
        passwordVersion?: number;
        wrappedVaultKey?: protocol_EncryptedEnvelope;
      };
      if (
        !loginResp.ok ||
        !loginBody.accountId ||
        !loginBody.deviceAuthId ||
        !loginBody.token ||
        !loginBody.wrappedVaultKey
      ) {
        self.postMessage({
          type: "error",
          code: loginBody.code ?? `LOGIN_FAILED_${loginResp.status}`,
        } satisfies WorkerMessage);
        return;
      }
      const pwVer = loginBody.passwordVersion ?? paramsBody.passwordVersion ?? 1;
      const unwrapped = loadedCore.unwrapAccountVaultKey(
        kekRes.value,
        loginBody.accountId,
        pwVer,
        loginBody.wrappedVaultKey,
      );
      if (!unwrapped.ok) {
        self.postMessage({ type: "error", code: "UNWRAP_VAULT_KEY_FAILED" } satisfies WorkerMessage);
        return;
      }
      const loadKind = isInitialLoad(cmd.existingAccountId, loginBody.accountId);
      if (loadKind === "another_account_present") {
        self.postMessage({ type: "error", code: "another_account_present" } satisfies WorkerMessage);
        return;
      }
      if (runtime && runtime.isUnlockedInMemory()) runtime.lock();
      currentAccountId = loginBody.accountId;
      currentKdfConfig = {
        saltB64: paramsBody.kdfSalt,
        memoryKib: kdfMemoryKib,
        iterations: kdfIterations,
        parallelism: kdfParallelism,
        wrappedVaultKey: loginBody.wrappedVaultKey,
      };
      const store = new IdbAccountStore(currentAccountId);
      const meta = await store.getMeta();
      if (meta.pendingOp?.ticket.opKind === "PasswordChange" || meta.mode === "Wiping") {
        self.postMessage({ type: "error", code: meta.mode === "Wiping" ? "edits_blocked" : "password_change_unknown_locked" } satisfies WorkerMessage);
        return;
      }
      const outbox = await store.readOutbox(1000);
      const outboxMaxSeq = outbox.reduce((m, r) => (r.seq > m ? r.seq : m), 0);
      const initialState: ClientState = {
        accountId: currentAccountId,
        deviceAuthId: loginBody.deviceAuthId,
        mode: "Locked",
        sessionEpoch: 1,
        generation: meta.generation || (loginBody.activeGeneration ?? 1),
        lastSeq: meta.lastSeq,
        latestSavedServerSeq: meta.latestSavedServerSeq,
        passwordVersion: pwVer,
        clientSyncVersion: 2,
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
      const signInRuntime: VaultRuntime = new VaultRuntime({
        core: loadedCore,
        store,
        apiBaseUrl,
        bearerToken: loginBody.token,
        initialState,
        initialPendingSignature: meta.pendingOp?.signature ?? null,
        ocrEngine: new DisposableWorkerCardOcrEngine(),
        onStateChange: () => postSnapshot(),
        onMoreToSend: sendNextBatch,
        onNotify: () => postSnapshot(),
        onOcrSuggestion: (suggestion, metrics) => {
          self.postMessage({
            type: "card_ocr_suggestion",
            suggestion,
            ...(metrics ? { metrics } : {}),
          } satisfies WorkerMessage);
        },
        onOcrStatus: (status) => {
          self.postMessage({ type: "card_ocr_status", status } satisfies WorkerMessage);
        },
      });
      // B1: gate BEFORE publishing the runtime so no intermediate state reaches the UI.
      if (loadKind === "initial") initialLoadGate.begin(signInRuntime);
      else initialLoadGate.clear();
      signInRuntime.adminRole = loginBody.isAdmin;
      runtime = signInRuntime;
      runtime.localKdfSaltB64 = paramsBody.kdfSalt;
      runtime.localKdfParams = { memoryKib: kdfMemoryKib, iterations: kdfIterations, parallelism: kdfParallelism };
      runtime.localWrappedVaultKey = loginBody.wrappedVaultKey;
      if (loadKind === "existing") {
        await store.persistPendingOp(meta.pendingOp, "Locked", runtime.getUnlockProfile());
      }
      await runtime.setLockPolicy(await store.getLockPolicy());
      await runtime.hydrateDeviceAuthState();
      const unlocked = signInRuntime.unlockWithVaultKey(unwrapped.value);
      await signInRuntime.hydrateUnlockedCache();
      if (runtime !== signInRuntime) return;
      if (loadKind === "existing" && signInRuntime.getState().sessionEpoch !== unlocked.sessionEpoch) return;
      // Re-authentication can already tell us a restore replaced the local generation.
      const reuseLocal = loadKind === "existing" && loginBody.activeGeneration === initialState.generation;
      if (loadKind === "initial") {
        const loaded = await runInitialLoad(signInRuntime, initialLoadGate);
        if (!loaded.ok || runtime !== signInRuntime) {
          stopTimers();
          if (signInRuntime.isUnlockedInMemory()) signInRuntime.lock();
          initialLoadGate.fail(signInRuntime);
          if (runtime === signInRuntime) {
            runtime = null;
            currentAccountId = "";
            currentKdfConfig = null;
          }
          self.postMessage({ type: "error", code: "initial_load_failed" } satisfies WorkerMessage);
          return;
        }
      } else if (!reuseLocal) {
        signInRuntime.triggerSyncNow();
        await signInRuntime.whenIdle();
        if (runtime !== signInRuntime || signInRuntime.getState().sessionEpoch !== unlocked.sessionEpoch) return;
      }
      if (!reuseLocal && signInRuntime.isUnlockedInMemory()) startTimers();
      self.postMessage({
        type: "auth_completed",
        accountId: currentAccountId,
        username: loginBody.username ?? cmd.username.trim(),
        isAdmin: runtime.adminRole,
        deviceAuthId: loginBody.deviceAuthId,
        apiBaseUrl,
        bearerToken: loginBody.token,
        kdfSalt: paramsBody.kdfSalt,
        kdfMemoryKib,
        kdfIterations,
        kdfParallelism,
        passwordVersion: pwVer,
        wrappedVaultKey: loginBody.wrappedVaultKey,
      } satisfies WorkerMessage);
      const timing = {
        ready: true,
        kdfMs: Math.round(kdf.durationMs),
        kdfPeakMiB: Math.round((kdf.peakMemoryBytes / (1024 * 1024)) * 10) / 10,
      };
      if (reuseLocal) await showUnlockedVault(signInRuntime, unlocked.sessionEpoch, timing);
      else await postFullView(timing);
      return;
    }

    if (cmd.type === "init") {
      stopTimers();
      if (runtime?.isUnlockedInMemory()) runtime.lock();
      initialLoadGate.clear();
      await ensureWasmLoaded(cmd.clientWasmUrl, cmd.kdfWasmUrl);
      currentAccountId = cmd.accountId;
      currentKdfConfig =
        cmd.kdfSalt && cmd.wrappedVaultKey
          ? {
              saltB64: cmd.kdfSalt,
              memoryKib: cmd.kdfMemoryKib ?? 32768,
              iterations: cmd.kdfIterations ?? 3,
              parallelism: cmd.kdfParallelism ?? 1,
              wrappedVaultKey: cmd.wrappedVaultKey,
            }
          : null;

      const store = new IdbAccountStore(cmd.accountId);
      const meta = await store.getMeta();
      // The window can still have the pre-change profile after a crash or a lost response.
      const saved = meta.unlockProfile;
      const otherDevice = saved && (saved.accountId !== cmd.accountId || saved.deviceAuthId !== cmd.deviceAuthId);
      const useSaved = saved && !otherDevice && saved.passwordVersion >= (cmd.passwordVersion ?? 1);
      if (useSaved) currentKdfConfig = kdfConfig(saved);
      const pendingPassword = meta.pendingOp?.ticket.opKind === "PasswordChange";
      const outbox = await store.readOutbox(1000);
      const outboxMaxSeq = outbox.reduce((m, r) => (r.seq > m ? r.seq : m), 0);

      const initialState: ClientState = {
        accountId: cmd.accountId,
        deviceAuthId: cmd.deviceAuthId,
        mode: meta.mode === "Wiping" || meta.mode === "DisabledLocked" ? meta.mode
          : otherDevice ? "RequiresOnlineSignIn" : pendingPassword ? "PasswordChangeUnknown"
          : meta.mode === "Unlocked" ? "Locked" : meta.mode,
        sessionEpoch: 1,
        generation: meta.generation,
        lastSeq: meta.lastSeq,
        latestSavedServerSeq: meta.latestSavedServerSeq,
        passwordVersion: useSaved ? saved.passwordVersion : cmd.passwordVersion ?? 1,
        clientSyncVersion: 2,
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
        core: core!,
        store,
        apiBaseUrl: cmd.apiBaseUrl,
        bearerToken: cmd.bearerToken,
        initialState,
        initialPendingSignature: meta.pendingOp?.signature ?? null,
        ocrEngine: new DisposableWorkerCardOcrEngine(),
        onStateChange: () => postSnapshot(),
        onMoreToSend: sendNextBatch,
        onNotify: () => postSnapshot(),
        onOcrSuggestion: (suggestion, metrics) => {
          self.postMessage({
            type: "card_ocr_suggestion",
            suggestion,
            ...(metrics ? { metrics } : {}),
          } satisfies WorkerMessage);
        },
        onOcrStatus: (status) => {
          self.postMessage({ type: "card_ocr_status", status } satisfies WorkerMessage);
        },
      });
      runtime.setOnline(cmd.online ?? (self.navigator?.onLine !== false));
      runtime.adminRole = cmd.isAdmin;
      if (currentKdfConfig) {
        runtime.localKdfSaltB64 = currentKdfConfig.saltB64;
        const { memoryKib, iterations, parallelism } = currentKdfConfig;
        runtime.localKdfParams = { memoryKib, iterations, parallelism };
        runtime.localWrappedVaultKey = currentKdfConfig.wrappedVaultKey;
      }
      await runtime.setLockPolicy(await store.getLockPolicy());
      await runtime.hydrateDeviceAuthState();
      postSnapshot({ ready: true });
      scheduleNextPoll();
      if (pendingPassword && runtime.getState().mode === "PasswordChangeUnknown" && (cmd.online ?? (self.navigator?.onLine !== false))) {
        runtime.triggerSyncNow();
        await runtime.whenIdle();
        await postFullView();
      }
      return;
    }

    if (initialLoadGate.blocksCommand(cmd.type)) {
      self.postMessage({ type: "error", code: "initial_load_pending" } satisfies WorkerMessage);
      return;
    }

    if (!runtime || !core || !kdfBytes) {
      self.postMessage({ type: "error", code: "WORKER_NOT_INITIALIZED" } satisfies WorkerMessage);
      return;
    }

    switch (cmd.type) {
      case "change_password": {
        const owner = runtime;
        const reply = (code?: string, profile?: UnlockProfile, quickUnlockDisabled?: boolean) => {
          if (runtime !== owner) return;
          self.postMessage({ type: "password_result", requestId: cmd.requestId,
            ok: !code, code, profile, quickUnlockDisabled } satisfies WorkerMessage);
        };
        if (cmd.newPassword !== cmd.confirmPassword) return reply("passwords_do_not_match");
        if (!currentKdfConfig) return reply("password_changed_sign_in_required");
        const { saltB64, memoryKib, iterations, parallelism } = currentKdfConfig;
        const params = { memoryKib, iterations, parallelism };
        const enrolled = owner.isDeviceAuthEnrolled();
        try {
          const result = await owner.changeMasterPassword({ currentPassword: cmd.currentPassword,
            newPassword: cmd.newPassword, currentKdfSaltB64: saltB64, currentKdfParams: params,
            newKdfParams: params, kdfWasmSource: kdfBytes });
          if (!result.ok) reply(result.code);
          else if (result.outcome === "Committed") reply(undefined, owner.getUnlockProfile(), enrolled);
          else if (result.outcome === "StillUnknown") reply("password_change_unknown_locked");
          else if (result.outcome === "Superseded") reply("password_changed_sign_in_required");
          else reply(result.code ?? "password_change_failed");
        } catch {
          reply("password_change_failed");
        }
        if (owner === runtime) await postFullView();
        return;
      }
      case "unlock": {
        const owner = runtime;
        const { sessionEpoch, mode, pendingOp } = owner.getState();
        if (mode !== "Locked" || pendingOp?.opKind === "PasswordChange") {
          self.postMessage({ type: "error", code: "unlock_blocked_by_mode" } satisfies WorkerMessage);
          return;
        }
        const salt = currentKdfConfig
          ? base64ToBytes(currentKdfConfig.saltB64)
          : new TextEncoder().encode(currentAccountId.slice(0, 16));
        const kdf = await deriveArgon2idDisposable(kdfBytes, cmd.password, salt, {
          memoryKib: currentKdfConfig?.memoryKib ?? (cmd.memoryKib ?? 32768),
          iterations: currentKdfConfig?.iterations ?? 2,
          parallelism: currentKdfConfig?.parallelism ?? 1,
        });
        if (runtime !== owner || owner.getState().sessionEpoch !== sessionEpoch || owner.getState().mode !== "Locked") {
          kdf.key.fill(0);
          return;
        }
        const kekRes = core.deriveAccountKek(bytesToBase64(kdf.key), currentAccountId);
        kdf.key.fill(0);
        if (!kekRes.ok) {
          self.postMessage({ type: "error", code: "KDF_DERIVE_FAILED" } satisfies WorkerMessage);
          return;
        }
        let vaultKeyB64: Base64Bytes = kekRes.value;
        if (currentKdfConfig) {
          const unwrapped = core.unwrapAccountVaultKey(
            kekRes.value,
            currentAccountId,
            runtime.getState().passwordVersion,
            currentKdfConfig.wrappedVaultKey,
          );
          if (!unwrapped.ok) {
            self.postMessage({ type: "error", code: "fresh_auth_failed" } satisfies WorkerMessage);
            return;
          }
          vaultKeyB64 = unwrapped.value;
        }
        const unlocked = owner.unlockWithVaultKey(vaultKeyB64);
        await owner.hydrateUnlockedCache();
        await showUnlockedVault(owner, unlocked.sessionEpoch, {
          kdfMs: Math.round(kdf.durationMs),
          kdfPeakMiB: Math.round((kdf.peakMemoryBytes / (1024 * 1024)) * 10) / 10,
        });
        return;
      }

      case "lock": {
        const owner = runtime;
        stopTimers();
        owner.lock();
        let ok = false;
        try {
          await owner.whenIdle();
          if (owner !== runtime) return;
          await postFullView();
          ok = !owner.isUnlockedInMemory() && owner.getState().mode === "Locked" && !owner.getState().pendingOp;
        } finally {
          if (cmd.requestId !== undefined && owner === runtime) {
            self.postMessage({ type: "restart_locked", requestId: cmd.requestId, ok } satisfies WorkerMessage);
          }
        }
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
        if (!runtime.isUnlockedInMemory()) return;
        lastSearch = {
          searchText: cmd.searchText,
          typeFilter: cmd.typeFilter,
          favoritesOnly: cmd.favoritesOnly,
          tagFilter: cmd.tagFilter,
        };
        await postFullView();
        return;
      }

      case "access": {
        const owner = runtime;
        const result = await owner.requestAccess(cmd.request, cmd.epoch,
          () => owner === runtime && initialLoadGate.mayPublish(owner), kdfBytes, currentKdfConfig);
        if (owner !== runtime || owner.getState().sessionEpoch !== cmd.epoch || !owner.isUnlockedInMemory()) return;
        self.postMessage({ type: "access_result", requestId: cmd.requestId, result } satisfies WorkerMessage);
        return;
      }

      case "open_entry": {
        const owner = runtime;
        const { sessionEpoch, generation } = owner.getState();
        const detail = await owner.openEntryDetail(cmd.entryId).catch(error => {
          if (cmd.refreshId === undefined) throw error;
          return null;
        });
        if (owner !== runtime || !owner.isUnlockedInMemory() || owner.getState().sessionEpoch !== sessionEpoch ||
            owner.getState().generation !== generation || !initialLoadGate.mayPublish(owner)) return;
        if (!detail) {
          if (cmd.refreshId !== undefined) {
            self.postMessage({ type: "mutation_result", requestId: cmd.refreshId, ok: false, code: "entry_changed" } satisfies WorkerMessage);
            return;
          }
          self.postMessage({ type: "error", code: "ENTRY_NOT_FOUND" } satisfies WorkerMessage);
          return;
        }
        const currentCardBankId =
          detail.entry.payload.entryType === "PaymentCard"
            ? (detail.entry.payload.card?.bankId ?? null)
            : null;
        const msg: WorkerMessage = {
          type: "entry_detail",
          epoch: sessionEpoch, generation, refreshId: cmd.refreshId,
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
        const res = await runtime.saveLocalDraft(cmd.draft).catch(() => ({ ok: false as const, code: "draft_storage_error" }));
        self.postMessage({
          type: "draft_saved", requestId: cmd.requestId, error: res.ok ? undefined : res.code,
        } satisfies WorkerMessage);
        if (!res.ok) return;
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
        }).catch(() => ({
          ok: false as const, decision: { kind: "Rejected" as const, code: "worker_operation_failed" },
        }));
        self.postMessage({ type: "save_result", requestId: cmd.requestId, ...res } satisfies WorkerMessage);
        await postFullView();
        return;
      }

      case "set_favorite": {
        const owner = runtime;
        const current = () => owner === runtime && owner.getState().sessionEpoch === cmd.epoch &&
          owner.getState().generation === cmd.generation && owner.isUnlockedInMemory() && initialLoadGate.mayPublish(owner);
        if (!current()) {
          self.postMessage({ type: "mutation_result", requestId: cmd.requestId, ok: false, code: "entry_changed" } satisfies WorkerMessage);
          return;
        }
        const result = await owner.setEntryFavorite(cmd.entryId, cmd.favorite, current);
        if (!current()) return;
        self.postMessage({ type: "mutation_result", requestId: cmd.requestId, ...result } satisfies WorkerMessage);
        await postFullView();
        if (result.ok && current()) {
          await owner.whenIdle();
          if (current()) await postFullView();
        }
        return;
      }

      case "set_entry_tags":
      case "save_tag":
      case "delete_tag": {
        const owner = runtime;
        const epoch = owner.getState().sessionEpoch;
        const current = () => owner === runtime && owner.getState().sessionEpoch === epoch && owner.isUnlockedInMemory();
        const result: { ok: boolean; tagId?: string; code?: string } = cmd.type === "save_tag"
          ? await owner.saveTag({ tagId: cmd.tagId, name: cmd.name, merge: cmd.merge })
          : cmd.type === "delete_tag" ? await owner.deleteTag(cmd.tagId)
          : await owner.setEntryTags(cmd.entryId, cmd.tagIds, current);
        if (!current()) return;
        self.postMessage({ type: "tag_result", requestId: cmd.requestId, ...result, tags: owner.listTags() } satisfies WorkerMessage);
        await postFullView();
        await owner.whenIdle().catch(() => undefined);
        if (current()) await postFullView();
        return;
      }

      case "delete_entry":
      case "delete_bank":
      case "save_bank": {
        const owner = runtime;
        let result: { ok: true } | { ok: false; code: string };
        try {
          result = cmd.type === "delete_entry"
            ? await owner.deleteSavedEntry(cmd.entryId, cmd.expectedChangeSeq, cmd.hasDraft)
            : cmd.type === "delete_bank"
              ? await owner.deleteBank(cmd.bankId, cmd.expectedChangeSeq)
              : await owner.saveBank({ bankId: cmd.bankId, name: cmd.name, archived: cmd.archived });
        } catch {
          result = { ok: false, code: "local_storage_error" };
        }
        if (runtime !== owner) return;
        self.postMessage({ type: "mutation_result", requestId: cmd.requestId,
          ok: result.ok, ...(!result.ok ? { code: result.code } : {}) } satisfies WorkerMessage);
        if (result.ok || cmd.type !== "save_bank") await postFullView();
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
        const owner = runtime;
        const ok = owner.isUnlockedInMemory() && (await owner.setLockPolicy(cmd.policy)).ok;
        if (runtime !== owner) return;
        postSnapshot();
        self.postMessage({ type: "lock_policy_result", requestId: cmd.requestId, ok } satisfies WorkerMessage);
        return;
      }

      case "user_activity": {
        reportExpiry(runtime.recordUserActivity());
        return;
      }

      case "visibility_hidden": {
        const action = runtime.onVisibilityHidden();
        reportExpiry(action);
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
        const owner = runtime;
        const action = owner.onVisibilityVisible();
        if (!reportExpiry(action, true) && owner.isUnlockedInMemory()) startTimers();
        self.postMessage({
          type: "visibility_result",
          action,
          unlocked: runtime.isUnlockedInMemory(),
          privacyHidden: runtime.isPrivacyHidden(),
        } satisfies WorkerMessage);
        // Do not hold the privacy cover waiting for the network on a brief return.
        await owner.whenIdle();
        if (runtime === owner) await postFullView();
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
          type: "backup_password_checked", panelId: cmd.panelId,
          policy,
          matches: cmd.password === cmd.confirmPassword,
        } satisfies WorkerMessage);
        return;
      }

      case "export_backup_encrypted":
      case "export_backup_plaintext": {
        const owner = runtime;
        const { sessionEpoch, passwordVersion, generation } = owner.getState();
        const request = ++lastExportRequest;
        const current = () => owner === runtime && owner.isUnlockedInMemory() && request === lastExportRequest &&
          owner.getState().sessionEpoch === sessionEpoch && owner.getState().passwordVersion === passwordVersion &&
          owner.getState().generation === generation;
        const fail = (code: string) => self.postMessage({
          type: "backup_exported", panelId: cmd.panelId, ok: false, code,
        } satisfies WorkerMessage);
        try {
          const authOk = cmd.deviceAuthPrfOutputB64
            ? (await owner.verifyDeviceAuthForExport({
                prfOutputB64: cmd.deviceAuthPrfOutputB64, environmentVerified: cmd.environmentVerified === true,
              })).ok
            : cmd.masterPassword !== undefined && await owner.verifyFreshMasterPasswordOffline({
                password: cmd.masterPassword, kdfWasmSource: kdfBytes,
              });
          if (!current() || !authOk) return fail("fresh_auth_failed");
          const res = cmd.type === "export_backup_encrypted"
            ? await owner.exportEncryptedBackup({
                freshAuthVerified: true, filePassword: cmd.filePassword,
                confirmFilePassword: cmd.confirmFilePassword, kdfWasmSource: kdfBytes,
              })
            : owner.exportPlaintextBackup({
                freshAuthVerified: true, plaintextWarningAccepted: cmd.plaintextWarningAccepted,
              });
          if (!res.ok) return fail(res.code);
          const pending = owner.getPendingExportConfirmation();
          if (!current() || !pending) return fail("export_failed");
          // Match the exact in-memory snapshot, even for two exports in the same second.
          issuedExports.set(pending, request);
          const { fileJson, createdAt, entryCount, bankCount } = res.exported;
          self.postMessage({
            type: "backup_exported", panelId: cmd.panelId, exportId: request, ok: true,
            encrypted: cmd.type === "export_backup_encrypted", fileJson, createdAt, entryCount, bankCount,
          } satisfies WorkerMessage);
        } catch { return fail("export_failed"); }
        await postFullView();
        return;
      }

      case "confirm_backup_saved": {
        const owner = runtime;
        const epoch = owner.getState().sessionEpoch;
        const pending = owner.getPendingExportConfirmation();
        const res = owner.isUnlockedInMemory() && pending && issuedExports.get(pending) === cmd.exportId
          ? await owner.confirmSavedBackupExport(pending).catch(() => ({ ok: false as const, code: "local_storage_error" }))
          : { ok: false as const, code: "no_pending_export" };
        if (runtime !== owner || !owner.isUnlockedInMemory() || owner.getState().sessionEpoch !== epoch) return;
        self.postMessage({
          type: "backup_confirmation", panelId: cmd.panelId, exportId: cmd.exportId,
          ...(res.ok ? { ok: true, meta: owner.getBackupMeta() } : res),
        } satisfies WorkerMessage);
        await postFullView();
        return;
      }

      case "list_clear": {
        self.postMessage({ type: "clear_list", panelId: cmd.panelId, entries: runtime.listClearCandidates(),
          tags: runtime.listTags() } satisfies WorkerMessage);
        return;
      }

      case "clear_entries": {
        const owner = runtime;
        const { sessionEpoch } = owner.getState();
        const current = () => owner === runtime && owner.isUnlockedInMemory() && owner.getState().sessionEpoch === sessionEpoch;
        const authOk = await owner.verifyFreshMasterPasswordOffline({ password: cmd.masterPassword, kdfWasmSource: kdfBytes })
          .catch(() => false);
        if (!current()) return;
        const result = authOk ? await owner.clearEntries(cmd.entryIds, cmd.filter, true)
          : { ok: false, deleted: 0, left: cmd.entryIds.length, code: "fresh_auth_failed" };
        if (!current()) return;
        self.postMessage({ type: "clear_result", panelId: cmd.panelId, result } satisfies WorkerMessage);
        await postFullView();
        await owner.whenIdle().catch(() => undefined);
        if (current()) await postFullView();
        return;
      }

      case "inspect_backup": {
        const header = runtime.inspectBackupHeader(cmd.fileJson);
        self.postMessage({ type: "backup_header", panelId: cmd.panelId, header } satisfies WorkerMessage);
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
            type: "backup_validated", panelId: cmd.panelId,
            ok: true,
            backup: res.backup,
          } satisfies WorkerMessage);
        } else {
          self.postMessage({
            type: "backup_validated", panelId: cmd.panelId,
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
        self.postMessage({ type: "restore_result", panelId: cmd.panelId, result } satisfies WorkerMessage);
        await postFullView();
        return;
      }

      case "reconfirm_restore": {
        const result = await runtime.reconfirmRestoreAfterRevisionChange({
          currentContentRevision: cmd.currentContentRevision,
          currentPassword: cmd.masterPassword,
          kdfWasmSource: kdfBytes,
        });
        self.postMessage({ type: "restore_result", panelId: cmd.panelId, result } satisfies WorkerMessage);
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
        // Diagnostics is a read of the current local state, not a sync or a health check.
        const owner = runtime;
        const epoch = owner.getState().sessionEpoch;
        if (!owner.isUnlockedInMemory() || !initialLoadGate.mayPublish(owner)) return;
        const snapshot = await owner.getDiagnosticsSnapshot();
        if (runtime !== owner || !owner.isUnlockedInMemory() || owner.getState().sessionEpoch !== epoch) return;
        self.postMessage({ type: "diagnostics", requestId: cmd.requestId, snapshot } satisfies WorkerMessage);
        return;
      }

      case "card_ocr_scan": {
        const rgba = new Uint8ClampedArray(cmd.rgbaBuffer);
        runtime.startCardOcrScan({ width: cmd.width, height: cmd.height, rgba }, cmd.sideHint);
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
        const owner = runtime;
        const res = await owner.requestDeviceAuthEnroll({
          masterPassword: cmd.masterPassword,
          kdfWasmSource: kdfBytes,
          environmentVerified: cmd.environmentVerified,
          pinRiskDisclosed: cmd.pinRiskDisclosed,
        }).catch(() => ({ ok: false as const, code: "device_auth_prepare_failed" }));
        if (owner !== runtime) return;
        if (res.ok) {
          self.postMessage({
            type: "device_auth_enroll_challenge",
            requestId: cmd.requestId,
            ok: true,
            opId: res.opId,
            epoch: res.epoch,
            prfSaltB64: res.prfSaltB64,
            accountId: currentAccountId,
          } satisfies WorkerMessage);
        } else {
          self.postMessage({
            type: "device_auth_enroll_challenge",
            requestId: cmd.requestId,
            ok: false,
            code: res.code,
          } satisfies WorkerMessage);
        }
        return;
      }

      case "device_auth_finish_enroll": {
        const owner = runtime;
        const res = await owner.completeDeviceAuthEnroll({
          opId: cmd.opId,
          epoch: cmd.epoch,
          ok: cmd.ok,
          credentialIdB64: cmd.credentialIdB64,
          prfSaltB64: cmd.prfSaltB64,
          prfOutputB64: cmd.prfOutputB64,
          environmentId: cmd.environmentId,
        }).catch(() => ({ ok: false as const, code: "device_auth_finish_failed" }));
        if (owner !== runtime) return;
        self.postMessage({
          type: "device_auth_enroll_result",
          requestId: cmd.requestId,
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
            type: "device_auth_unlock_challenge", requestId: cmd.requestId,
            ok: true,
            credentialIdB64: res.credentialIdB64,
            prfSaltB64: res.prfSaltB64,
          } satisfies WorkerMessage);
        } else {
          self.postMessage({
            type: "device_auth_unlock_challenge", requestId: cmd.requestId,
            ok: false,
            code: res.code,
          } satisfies WorkerMessage);
        }
        return;
      }

      case "device_auth_unlock_complete": {
        const owner = runtime;
        const res = await owner.unlockWithDeviceAuth({
          prfOutputB64: cmd.prfOutputB64,
          environmentVerified: cmd.environmentVerified,
        });
        if (!res.ok) {
          self.postMessage({ type: "error", code: res.code } satisfies WorkerMessage);
          return;
        }
        await showUnlockedVault(owner, res.state.sessionEpoch);
        return;
      }

      case "device_auth_export_begin": {
        const res = await runtime.getDeviceAuthChallenge("ExportBackup", cmd.environmentVerified);
        if (res.ok) {
          self.postMessage({
            type: "device_auth_export_challenge", panelId: cmd.panelId,
            ok: true,
            mode: cmd.mode,
            credentialIdB64: res.credentialIdB64,
            prfSaltB64: res.prfSaltB64,
          } satisfies WorkerMessage);
        } else {
          self.postMessage({
            type: "device_auth_export_challenge", panelId: cmd.panelId,
            ok: false,
            mode: cmd.mode,
            code: res.code,
          } satisfies WorkerMessage);
        }
        return;
      }

      case "msecure_preview": {
        const owner = runtime;
        try {
          const res = await owner.previewMsecureCsv(cmd.csvText, cmd.fileName);
          if (owner !== runtime) return;
          if (res.ok) {
            self.postMessage({
              type: "msecure_preview_result",
              requestId: cmd.requestId,
              ok: true,
              sessionId: res.sessionId,
              summary: res.summary,
            } satisfies WorkerMessage);
          } else {
            self.postMessage({
              type: "msecure_preview_result",
              requestId: cmd.requestId,
              ok: false,
              code: res.code,
            } satisfies WorkerMessage);
          }
        } catch {
          if (owner !== runtime) return;
          self.postMessage({
            type: "msecure_preview_result",
            requestId: cmd.requestId,
            ok: false,
            code: "invalid_csv",
          } satisfies WorkerMessage);
        }
        return;
      }

      case "msecure_commit": {
        const owner = runtime;
        try {
          const res = await owner.commitMsecureImport(cmd.sessionId, cmd.selectedIds, (done, total) => {
            if (owner !== runtime) return;
            self.postMessage({
              type: "msecure_commit_progress",
              requestId: cmd.requestId,
              done,
              total,
            } satisfies WorkerMessage);
          });
          if (owner !== runtime) return;
          self.postMessage({
            type: "msecure_commit_result",
            requestId: cmd.requestId,
            ...res,
          } satisfies WorkerMessage);
          await postFullView();
        } catch {
          if (owner !== runtime) return;
          self.postMessage({
            type: "msecure_commit_result",
            requestId: cmd.requestId,
            ok: false,
            imported: 0,
            skipped: 0,
            failed: cmd.selectedIds.length,
            remaining: cmd.selectedIds.length,
            banksCreated: 0,
            failedTitles: [],
            cancelled: false,
            stoppedByLock: false,
            code: "local_storage_error",
          } satisfies WorkerMessage);
        }
        return;
      }

      case "msecure_cancel": {
        runtime.cancelMsecureImport(cmd.sessionId);
        return;
      }
    }
  } catch {
    // B1: an unexpected failure during a pending first load must fail closed, never leave it unlocked.
    if (runtime && initialLoadGate.isPending(runtime)) {
      stopTimers();
      const failedRuntime = runtime;
      if (failedRuntime.isUnlockedInMemory()) failedRuntime.lock();
      initialLoadGate.fail(failedRuntime);
      runtime = null;
      currentAccountId = "";
      currentKdfConfig = null;
      self.postMessage({ type: "error", code: "initial_load_failed" } satisfies WorkerMessage);
      return;
    }
    self.postMessage({ type: "error", code: "WORKER_OPERATION_FAILED" } satisfies WorkerMessage);
  }
};
