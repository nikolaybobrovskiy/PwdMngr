import {
  base64ToBytes,
  bytesToBase64,
  type backup_format_BackupExportResult,
  type backup_format_BackupHeaderInfo,
  type backup_format_BackupReminderDecision,
  type backup_format_ValidatedBackup,
  type Base64Bytes,
  type card_ocr_CardOcrSuggestion,
  type ClientCore,
  type ClientEvent,
  type ClientState,
  type crypto_format_GeneratedPassword,
  type crypto_format_PasswordGenOptions,
  type DeviceAuthAction,
  type HostEffect,
  type protocol_BackupWatermark,
  type protocol_EncryptedEnvelope,
  type protocol_OpKind,
  type protocol_OpOutcomeKind,
  type protocol_OpTicket,
  type protocol_PullEntryRow,
  type protocol_PushOpResult,
  type protocol_StatusSnapshot,
  type vault_domain_BankChoice,
  type vault_domain_BankPayload,
  type vault_domain_DraftConflictStatus,
  type vault_domain_DraftMeta,
  type vault_domain_DraftPayload,
  type vault_domain_DraftSaveDecision,
  type vault_domain_DraftSaveIntent,
  type vault_domain_DraftStatusItem,
  type vault_domain_EntryType,
  type vault_domain_IndexedBank,
  type vault_domain_IndexedEntry,
  type vault_domain_LockTimerAction,
  type vault_domain_LockTimerPolicy,
  type vault_domain_SavedEntrySummary,
  type vault_domain_SearchResponse,
  type vault_domain_SignOutCheckResult,
  type vault_domain_VaultEntryPayload,
} from "../../../generated/ak0/ClientCore/ClientCore.ts";
import {
  DEFAULT_BACKUP_META,
  DEFAULT_LOCK_POLICY,
  MutationRefused,
  type LocalSaveGuardOptions,
  type AccountStore,
  type BackupReminderMeta,
  type SignedPendingOp,
  type UnlockProfile,
  type StoredDraftRecord,
  type StoredEntryRecord,
} from "../adapters/idb.ts";
import {
  InProcessOfflineCardOcrEngine,
  type CardOcrEngine,
  type CardOcrEngineResult,
  type CardOcrImageBuffer,
} from "../adapters/cardOcr.ts";
import type { AccessRequest, AccessResult } from "../access.ts";
import { executeAccess } from "./accessService.ts";
import type { StoredDeviceAuthEnrollment } from "../adapters/deviceAuth.ts";
import { deriveArgon2idDisposable, type KdfParams } from "../adapters/kdf.ts";

export interface DiagnosticsSnapshot {
  readonly appVersion: string;
  readonly clientWasmSha256: string;
  readonly serviceWasmSha256: string | null;
  readonly clientSyncVersion: number;
  readonly mode: ClientState["mode"];
  readonly generation: number;
  readonly lastSeq: number;
  readonly outboxCount: number;
  readonly draftCount: number;
  readonly nextPollDelayMs: number;
  readonly lastSyncAt: string | null;
  readonly lastErrorCode: string | null;
  readonly backupCovered: boolean;
  readonly lastConfirmedBackupAt: string | null;
  readonly lastConfirmedBackupCreatedAt: string | null;
  readonly lastRestoreAt: string | null;
  readonly lastRestoreSourceCreatedAt: string | null;
}

export type ValidatedRestoreResult =
  | { readonly outcome: "Committed"; readonly newGeneration: number }
  | {
      readonly outcome: "RevisionChanged";
      readonly currentContentRevision: number;
      readonly ticket: protocol_OpTicket;
      readonly signature: string;
    }
  | { readonly outcome: "StillUnknown"; readonly ticket: protocol_OpTicket; readonly signature: string }
  | { readonly outcome: "Superseded"; readonly newGeneration: number | null }
  | { readonly outcome: "DefinitivelyNotCommitted"; readonly reason: string }
  | { readonly outcome: "AuthFailed" }
  | { readonly outcome: "Rejected"; readonly code: string };

export type FetchLike = (input: string | URL | Request, init?: RequestInit) => Promise<Response>;

export interface VaultRuntimeConfig {
  readonly core: ClientCore;
  readonly store: AccountStore;
  readonly apiBaseUrl: string;
  readonly bearerToken: string;
  readonly initialState: ClientState;
  readonly initialPendingSignature?: string | null;
  readonly fetchFn?: FetchLike;
  readonly now?: () => Date;
  readonly ocrEngine?: CardOcrEngine;
  readonly onNotify?: (code: string) => void;
  readonly onStateChange?: (state: ClientState) => void;
  readonly onOcrSuggestion?: (
    suggestion: card_ocr_CardOcrSuggestion | null,
    metrics?: { readonly inferenceMs: number; readonly peakWorkingBytes: number; readonly engineName: string },
  ) => void;
  readonly onDeviceAuthEnrollRequested?: (opId: number, epoch: number) => void;
}

export interface RestoreStageInput {
  readonly entryId: string;
  readonly opKind: protocol_OpKind;
  readonly plaintextJson: string;
  readonly editedAt: string;
}

export interface RestoreFaultOptions {
  /** Drop the network call BEFORE reaching /api/restore/activate (server never commits). */
  readonly dropBeforeActivate?: boolean;
  /** Let /api/restore/activate commit on server, then throw as if the HTTP reply dropped! */
  readonly dropReplyAfterActivate?: boolean;
}

export interface PasswordChangeFaultOptions {
  /** Drop the request BEFORE reaching /api/account/password-change (server never commits). */
  readonly dropBeforeSubmit?: boolean;
  /** Let /api/account/password-change commit on server, then drop the HTTP reply (A43). */
  readonly dropReplyAfterCommit?: boolean;
}

type GuardedSaveOutcome =
  | { readonly kind: "Committed"; readonly entryId: string }
  | {
      readonly kind: "Conflict";
      readonly conflict: "Outdated" | "Deleted" | "DraftAlreadyConsumed";
      readonly currentServerVersion: number;
    }
  | { readonly kind: "Failed"; readonly code?: string };

type MutationResult = { readonly ok: true } | { readonly ok: false; readonly code: string };

interface LocalMutation {
  readonly guard: LocalSaveGuardOptions;
  result?: MutationResult;
}

interface GuardedSaveSlot {
  outcome: GuardedSaveOutcome | null;
}

export class VaultRuntime {
  private readonly core: ClientCore;
  private readonly store: AccountStore;
  private readonly apiBaseUrl: string;
  private bearerToken: string;
  private readonly fetchFn: FetchLike;
  private readonly now: () => Date;
  private readonly ocrEngine: CardOcrEngine;
  private readonly onNotify?: (code: string) => void;
  private readonly onStateChange?: (state: ClientState) => void;
  private readonly onOcrSuggestion?: (
    suggestion: card_ocr_CardOcrSuggestion | null,
    metrics?: { readonly inferenceMs: number; readonly peakWorkingBytes: number; readonly engineName: string },
  ) => void;
  private readonly onDeviceAuthEnrollRequested?: (opId: number, epoch: number) => void;

  private state: ClientState;
  private vaultKeyB64: Base64Bytes | null = null;
  private pendingSignature: string | null = null;
  private deviceAuthEnrolled = false;
  public localKdfSaltB64: Base64Bytes | null = null;
  public localKdfParams: KdfParams | null = null;
  public localWrappedVaultKey: protocol_EncryptedEnvelope | null = null;
  public readonly notifications: string[] = [];

  private readonly eventQueue: ClientEvent[] = [];
  private readonly localMutations = new WeakMap<ClientEvent, LocalMutation>();
  private draining = false;
  private readonly activeOps = new Map<number, () => void>();
  private readonly inflightTasks = new Set<Promise<void>>();
  private storageChain: Promise<void> = Promise.resolve();
  private online = true;

  // Slice 1B in-memory unlocked caches & timers (cleared immediately on ClearVaultMemory / lock)
  private readonly decryptedEntries = new Map<string, vault_domain_IndexedEntry>();
  private readonly decryptedBanks = new Map<string, vault_domain_IndexedBank>();
  private readonly decryptedDrafts = new Map<string, vault_domain_DraftPayload>();
  private readonly recentEntryIds: string[] = [];
  private lastGeneratedPasswordPreview: crypto_format_GeneratedPassword | null = null;
  private lockPolicy: vault_domain_LockTimerPolicy = { ...DEFAULT_LOCK_POLICY };
  private lastUserActivityMs: number;
  private hiddenSinceMs: number | null = null;
  private privacyHidden = false;
  private consecutiveSyncErrors = 0;
  /** B5: per-operation guarded-save outcome slots, FIFO per draftId (no shared "last" state). */
  private readonly guardedSaveSlots = new Map<string, GuardedSaveSlot[]>();

  // Slice 1C Backup/Reminder state & local-only diagnostics (B3/B5/R8/R11/A18)
  private backupMeta: BackupReminderMeta = { ...DEFAULT_BACKUP_META };
  private pendingExportConfirmation: {
    readonly watermark: protocol_BackupWatermark;
    readonly createdAt: string;
  } | null = null;
  private pendingA18Restore: {
    readonly ticket: protocol_OpTicket;
    readonly signature: string;
    readonly expectedCount: number;
    readonly sourceBackupCreatedAt: string;
  } | null = null;
  private readonly appVersion = "0.2.0-gate2";
  private lastSyncAt: string | null = null;
  private completedSyncs = 0;
  private lastErrorCode: string | null = null;
  private serviceWasmSha256: string | null = null;
  private pendingWipeIncomplete = false;

  // Gate 2 transient OCR state (strictly volatile in-memory; wiped on lock/hide/cancel/sign-out)
  private queuedOcrInput: { readonly image: CardOcrImageBuffer; readonly sideHint?: "front" | "back" } | null = null;
  private readonly pendingRawOcrByOp = new Map<number, CardOcrEngineResult>();
  private pendingCardOcrSuggestion: card_ocr_CardOcrSuggestion | null = null;
  private lastOcrMetrics: { readonly inferenceMs: number; readonly peakWorkingBytes: number; readonly engineName: string } | null = null;
  private pendingDeviceAuthEnrollOp: { readonly opId: number; readonly epoch: number } | null = null;

  constructor(config: VaultRuntimeConfig) {
    this.core = config.core;
    this.store = config.store;
    this.apiBaseUrl = config.apiBaseUrl.replace(/\/+$/, "");
    this.bearerToken = config.bearerToken;
    this.fetchFn = config.fetchFn ?? globalThis.fetch.bind(globalThis);
    this.now = config.now ?? (() => new Date());
    this.ocrEngine = config.ocrEngine ?? new InProcessOfflineCardOcrEngine();
    this.onNotify = config.onNotify;
    this.onStateChange = config.onStateChange;
    this.onOcrSuggestion = config.onOcrSuggestion;
    this.onDeviceAuthEnrollRequested = config.onDeviceAuthEnrollRequested;
    this.state = config.initialState;
    this.deviceAuthEnrolled = config.initialState.deviceAuthEnrolled === true;
    this.pendingSignature = config.initialPendingSignature ?? null;
    this.lastUserActivityMs = this.now().getTime();
  }

  private settleGuardedSave(draftId: string, outcome: GuardedSaveOutcome): void {
    const queue = this.guardedSaveSlots.get(draftId);
    const slot = queue?.find((s) => s.outcome === null);
    if (slot) slot.outcome = outcome;
  }

  private releaseGuardedSaveSlot(draftId: string, slot: GuardedSaveSlot): void {
    const queue = this.guardedSaveSlots.get(draftId);
    if (!queue) return;
    const i = queue.indexOf(slot);
    if (i >= 0) queue.splice(i, 1);
    if (queue.length === 0) this.guardedSaveSlots.delete(draftId);
  }

  private discardTransientOcrState(): void {
    if (this.queuedOcrInput) {
      this.queuedOcrInput.image.rgba.fill(0);
      this.queuedOcrInput = null;
    }
    this.pendingRawOcrByOp.clear();
    this.pendingCardOcrSuggestion = null;
    this.lastOcrMetrics = null;
    this.ocrEngine.terminate();
  }

  private clearInMemorySecrets(): void {
    this.vaultKeyB64 = null;
    this.decryptedEntries.clear();
    this.decryptedBanks.clear();
    this.decryptedDrafts.clear();
    this.recentEntryIds.length = 0;
    this.lastGeneratedPasswordPreview = null;
    this.pendingExportConfirmation = null;
    this.pendingDeviceAuthEnrollOp = null;
    this.discardTransientOcrState();
    this.onOcrSuggestion?.(null);
    this.hiddenSinceMs = null;
    this.privacyHidden = false;
  }

  getState(): ClientState {
    return this.state;
  }

  getUnlockProfile(): UnlockProfile | undefined {
    const params = this.localKdfParams;
    if (!params || !this.localKdfSaltB64 || !this.localWrappedVaultKey) return undefined;
    const { accountId, deviceAuthId, passwordVersion } = this.state;
    return {
      accountId, deviceAuthId, passwordVersion, kdfSalt: this.localKdfSaltB64,
      kdfMemoryKib: params.memoryKib, kdfIterations: params.iterations, kdfParallelism: params.parallelism,
      wrappedVaultKey: this.localWrappedVaultKey,
    };
  }

  isUnlockedInMemory(): boolean {
    return this.vaultKeyB64 !== null;
  }

  isDeviceAuthEnrolled(): boolean {
    return this.deviceAuthEnrolled || this.state.deviceAuthEnrolled === true;
  }

  setDeviceAuthEnrolled(v: boolean): void {
    this.deviceAuthEnrolled = v;
    this.state = {
      ...this.state,
      deviceAuthEnrolled: v,
      deviceAuthPwVersion: v ? this.state.passwordVersion : null,
    };
  }

  setOnline(online: boolean): void {
    this.online = online;
  }

  isBackupCovered(): boolean {
    return this.core.clientIsBackupCovered(this.state);
  }

  /** Supply decrypted vault key (from disposable KDF unwrap) and transition Locked -> Unlocked. */
  unlockWithVaultKey(vaultKeyB64: Base64Bytes): ClientState {
    if (this.getState().mode !== "Locked" || this.state.pendingOp?.opKind === "PasswordChange") return this.state;
    this.vaultKeyB64 = vaultKeyB64;
    this.dispatch({ kind: "UnlockSucceeded" });
    if (this.state.mode !== "Unlocked" && this.state.mode !== "RestoreReadOnly") {
      this.clearInMemorySecrets();
    } else {
      this.lastUserActivityMs = this.now().getTime();
      this.hiddenSinceMs = null;
      this.privacyHidden = false;
    }
    return this.state;
  }

  lock(): ClientState {
    this.dispatch({ kind: "LockRequested" });
    return this.state;
  }

  saveEntry(entryId: string, opKind: protocol_OpKind, plaintextJson: string, nowUtc?: string): void {
    if (!this.vaultKeyB64) {
      this.notifications.push("vault_locked");
      this.onNotify?.("vault_locked");
      return;
    }
    const ts = nowUtc ?? this.isoNow();
    this.dispatch({
      kind: "SaveEntryRequested",
      entryId,
      opKind,
      plaintextJson,
      vaultKey: this.vaultKeyB64,
      nowUtc: ts,
    });
  }

  deleteEntry(entryId: string, nowUtc?: string): void {
    const ts = nowUtc ?? this.isoNow();
    this.dispatch({ kind: "DeleteEntryRequested", entryId, nowUtc: ts });
  }

  async deleteSavedEntry(entryId: string, expectedChangeSeq: number, hasDraft: boolean): Promise<MutationResult> {
    const { sessionEpoch, generation } = this.state;
    const checkCurrent = () => this.checkWritable(sessionEpoch, generation);
    try {
      checkCurrent();
      const [entry, allDrafts] = await Promise.all([this.store.getEntry(entryId), this.store.listDrafts()]);
      checkCurrent();
      const drafts = allDrafts.filter(d => d.targetEntryId === entryId);
      if (!entry || entry.isDeleted || entry.opKind !== "UpsertEntry" || entry.changeSeq !== expectedChangeSeq ||
          (drafts.length > 0) !== hasDraft) return { ok: false, code: "entry_changed" };
      return this.commitMutation({ kind: "DeleteEntryRequested", entryId, nowUtc: this.isoNow() }, {
        checkCurrent, deleteProof: { entry, drafts },
      });
    } catch (error) {
      return { ok: false, code: error instanceof MutationRefused ? error.message : "local_storage_error" };
    }
  }

  private checkWritable(epoch: number, generation: number): void {
    const s = this.state;
    if (!this.vaultKeyB64 || s.sessionEpoch !== epoch) throw new MutationRefused("vault_locked");
    if (s.mode !== "Unlocked" || s.pendingOp || s.generation !== generation) throw new MutationRefused("edits_blocked");
  }

  private async commitMutation(event: ClientEvent, guard: LocalSaveGuardOptions): Promise<MutationResult> {
    // Bind to this dispatch, not to an entry ID or the last completed write.
    const mutation: LocalMutation = { guard };
    this.localMutations.set(event, mutation);
    try {
      this.dispatch(event);
      await this.whenIdle();
    } catch {
      // Only a completed transaction can report success, even if a later sync fails.
    } finally {
      this.localMutations.delete(event);
    }
    return mutation.result ?? { ok: false, code: "local_storage_error" };
  }

  triggerSync(): void {
    // Resolving a ticket can cancel it. Never race that request against the live submission.
    if (this.state.pendingOp?.opKind === "PasswordChange" &&
        (this.state.mode === "Unlocked" || this.state.mode === "Locked")) return;
    this.dispatch({ kind: "SyncTriggered", online: this.online });
  }

  confirmBackupExport(exportedServerSeq: number, includedOutboxMaxSeq: number): void {
    this.dispatch({
      kind: "BackupExportConfirmed",
      watermark: {
        generation: this.state.generation,
        exportedServerSeq,
        includedOutboxMaxSeq,
      },
      nowUtc: this.isoNow(),
    });
  }

  /** Decrypt all live (non-deleted) entries from local store using in-memory vault key. */
  async decryptStoredEntries(): Promise<
    Array<{ readonly entryId: string; readonly opKind: protocol_OpKind; readonly changeSeq: number; readonly plaintextJson: string }>
  > {
    if (!this.vaultKeyB64) throw new Error("Vault is locked");
    const records = await this.store.listEntries();
    const out: Array<{
      readonly entryId: string;
      readonly opKind: protocol_OpKind;
      readonly changeSeq: number;
      readonly plaintextJson: string;
    }> = [];
    for (const r of records) {
      if (r.isDeleted || !r.envelope) continue;
      const opened = this.core.openVaultEntry(
        this.vaultKeyB64,
        this.state.accountId,
        this.state.generation,
        r.entryId,
        r.opKind,
        r.envelope,
      );
      if (!opened.ok) {
        throw new Error(`AEAD open failed for entry: ${opened.error}`);
      }
      out.push({
        entryId: r.entryId,
        opKind: r.opKind,
        changeSeq: r.changeSeq,
        plaintextJson: opened.value,
      });
    }
    return out;
  }

  /**
   * Gate 0 Staged Online Restore flow (§4, A17, A18, A22):
   * 1. Mint signed ticket -> RestoreSubmitted (enters RestoreReadOnly, persists pendingOp).
   * 2. Re-encrypt every entry under targetGeneration = ticket.baseGeneration + 1 and stage in 50-item batches.
   * 3. Call /api/restore/activate (with optional test fault injection to prove A17 & A22).
   */
  async runStagedRestore(
    entries: readonly RestoreStageInput[],
    faults?: RestoreFaultOptions,
  ): Promise<{ readonly ticket: protocol_OpTicket; readonly signature: string }> {
    if (!this.vaultKeyB64) throw new Error("Vault must be unlocked to restore");
    const ticketResp = await this.apiJson<{ ticket: protocol_OpTicket; signature: string }>(
      "POST",
      "/api/ops/ticket",
      { opKind: "Restore" },
    );
    if (!ticketResp.ok) throw new Error(`Ticket mint failed (${ticketResp.status})`);
    const { ticket, signature } = ticketResp.data;
    const targetGen = ticket.baseGeneration + 1;

    this.pendingSignature = signature;
    this.dispatch({ kind: "RestoreSubmitted", ticket });
    await this.whenIdle();

    // Stage encrypted entries in 50-item batches bound to targetGen AAD
    for (let i = 0; i < entries.length; i += 50) {
      const slice = entries.slice(i, i + 50);
      const stagedBatch = slice.map((e) => {
        const sealed = this.core.sealVaultEntry(
          this.vaultKeyB64!,
          this.state.accountId,
          targetGen,
          e.entryId,
          e.opKind,
          e.plaintextJson,
        );
        if (!sealed.ok) throw new Error(`Seal failed during restore staging: ${sealed.error}`);
        return {
          entryId: e.entryId,
          opKind: e.opKind,
          isDeleted: false,
          editedAt: e.editedAt,
          envelope: sealed.value,
        };
      });
      const stageResp = await this.apiJson("POST", "/api/restore/stage", {
        ticket,
        signature,
        entries: stagedBatch,
      });
      if (!stageResp.ok) throw new Error(`Restore stage failed (${stageResp.status})`);
    }

    const opId = this.state.nextOpSeq;
    const epoch = this.state.sessionEpoch;

    if (faults?.dropBeforeActivate) {
      // Simulate connection drop BEFORE activate reaches server -> StillUnknown (A17)
      this.dispatch({
        kind: "RestoreActivateReply",
        opId,
        epoch,
        outcome: "StillUnknown",
        newGeneration: null,
      });
      await this.whenIdle();
      return { ticket, signature };
    }

    const actResp = await this.apiJson<{
      outcome?: protocol_OpOutcomeKind;
      newGeneration?: number | null;
    }>("POST", "/api/restore/activate", {
      ticket,
      signature,
      expectedCount: entries.length,
    });

    if (faults?.dropReplyAfterActivate) {
      // Server committed, but simulate HTTP response lost in flight -> StillUnknown (A17)
      this.dispatch({
        kind: "RestoreActivateReply",
        opId,
        epoch,
        outcome: "StillUnknown",
        newGeneration: null,
      });
      await this.whenIdle();
      return { ticket, signature };
    }

    const outcome: protocol_OpOutcomeKind = actResp.data?.outcome ?? "StillUnknown";
    this.dispatch({
      kind: "RestoreActivateReply",
      opId,
      epoch,
      outcome,
      newGeneration: actResp.data?.newGeneration ?? null,
    });
    await this.whenIdle();
    return { ticket, signature };
  }

  /**
   * Slice 1A Online Master-Password Change (A13, A27, A38, A40, A42, A43, §4):
   * Re-wraps the SAME random vault key under the new master password without changing generation.
   */
  async changeMasterPassword(opts: {
    readonly currentPassword: string;
    readonly currentKdfSaltB64: Base64Bytes;
    readonly currentKdfParams: KdfParams;
    readonly newPassword: string;
    readonly newKdfParams: KdfParams;
    readonly kdfWasmSource: BufferSource | WebAssembly.Module;
    readonly faults?: PasswordChangeFaultOptions;
  }): Promise<
    | { readonly ok: true; readonly ticket: protocol_OpTicket; readonly signature: string; readonly outcome: protocol_OpOutcomeKind; readonly code?: string }
    | { readonly ok: false; readonly code: string }
  > {
    if (!this.vaultKeyB64) return { ok: false, code: "vault_locked" };
    if (!this.online) return { ok: false, code: "offline" };
    const { sessionEpoch: epoch, generation, passwordVersion, deviceAuthId } = this.state;
    const current = () => this.online && this.vaultKeyB64 && this.state.sessionEpoch === epoch &&
      this.state.deviceAuthId === deviceAuthId && this.state.passwordVersion === passwordVersion &&
      this.state.generation === generation && this.state.mode === "Unlocked" && !this.state.syncPausedUpdate;
    if (!current() || this.state.pendingOp) return { ok: false, code: "edits_blocked" };
    // A40: validate new password offline BEFORE touching network
    const pwPolicy = this.core.checkMasterPassword(opts.newPassword);
    if (!pwPolicy.ok) {
      return {
        ok: false,
        code: pwPolicy.isBlocklisted ? "password_blocklisted" : "password_policy_failed",
      };
    }

    const ticketResp = await this.apiJson<{ ticket: protocol_OpTicket; signature: string }>(
      "POST",
      "/api/ops/ticket",
      { opKind: "PasswordChange" },
      AbortSignal.timeout(30_000),
    ).catch(() => null);
    if (!ticketResp?.ok || !ticketResp.data) return { ok: false, code: "unavailable" };
    const { ticket, signature } = ticketResp.data;
    if (!current() || !signature || ticket?.opKind !== "PasswordChange" || !ticket.opId ||
        ticket.basePasswordVersion !== passwordVersion || ticket.accountId !== this.state.accountId ||
        ticket.baseGeneration !== generation) return { ok: false, code: "edits_blocked" };
    const nextPwVer = ticket.basePasswordVersion + 1;

    // Fresh current-password verifier (A13)
    const curKdf = await deriveArgon2idDisposable(
      opts.kdfWasmSource,
      opts.currentPassword,
      base64ToBytes(opts.currentKdfSaltB64),
      opts.currentKdfParams,
    );
    const curVerifier = this.core.deriveAccountAuthVerifier(
      bytesToBase64(curKdf.key),
      this.state.accountId,
    );
    curKdf.key.fill(0);
    if (!curVerifier.ok) return { ok: false, code: "current_kdf_failed" };

    // New password KDF + HKDF + re-wrap SAME vault key (A38)
    const newSaltRes = this.core.generateNewKdfSalt();
    if (!newSaltRes.ok) return { ok: false, code: "rng_failed" };
    const newKdf = await deriveArgon2idDisposable(
      opts.kdfWasmSource,
      opts.newPassword,
      base64ToBytes(newSaltRes.value),
      opts.newKdfParams,
    );
    const newKdfB64 = bytesToBase64(newKdf.key);
    newKdf.key.fill(0);
    if (!current() || this.state.pendingOp || this.state.activeSyncOpId != null) {
      return { ok: false, code: "edits_blocked" };
    }
    const newKek = this.core.deriveAccountKek(newKdfB64, this.state.accountId);
    const newVerifier = this.core.deriveAccountAuthVerifier(newKdfB64, this.state.accountId);
    if (!newKek.ok || !newVerifier.ok) return { ok: false, code: "new_kdf_failed" };

    const newWrapped = this.core.wrapAccountVaultKey(
      newKek.value,
      this.state.accountId,
      nextPwVer,
      this.vaultKeyB64,
    );
    if (!newWrapped.ok) return { ok: false, code: "rewrap_failed" };

    // Persist pendingOp BEFORE submission so timeout/crash enters A43!
    this.pendingSignature = signature;
    this.dispatch({ kind: "PasswordChangeSubmitted", ticket });
    const persisted = await this.whenIdle().then(() => true, () => false);

    const opId = this.state.nextOpSeq;
    const ownsTicket = () => this.getState().pendingOp?.opId === ticket.opId &&
      this.state.deviceAuthId === deviceAuthId && (this.state.mode === "Unlocked" || this.state.mode === "Locked");
    if (!ownsTicket()) return { ok: false, code: "edits_blocked" };
    if (!current() || !persisted) {
      this.dispatch({ kind: "PasswordChangeReply", opId, epoch, outcome: "DefinitivelyNotCommitted", newPasswordVersion: null });
      await this.whenIdle().catch(() => undefined);
      return { ok: false, code: persisted ? "edits_blocked" : "local_storage_error" };
    }

    const resp = opts.faults?.dropBeforeSubmit ? null : await this.apiJson<{
      outcome?: protocol_OpOutcomeKind;
      newPasswordVersion?: number | null;
      code?: string;
    }>("POST", "/api/account/password-change", {
      ticket,
      signature,
      currentAuthVerifier: curVerifier.value,
      newAuthVerifier: newVerifier.value,
      newKdfSalt: newSaltRes.value,
      newKdfMemoryKib: opts.newKdfParams.memoryKib,
      newKdfIterations: opts.newKdfParams.iterations,
      newKdfParallelism: opts.newKdfParams.parallelism,
      newWrappedVaultKey: newWrapped.value,
    }, AbortSignal.timeout(30_000)).catch(() => null);

    if (!ownsTicket()) return { ok: false, code: "edits_blocked" };
    const data = opts.faults?.dropReplyAfterCommit ? null : resp?.data;
    const outcome: protocol_OpOutcomeKind = data?.outcome === "Committed" && resp?.ok && data.newPasswordVersion === nextPwVer
      ? "Committed" : data?.outcome === "DefinitivelyNotCommitted" || data?.outcome === "Superseded"
        ? data.outcome : "StillUnknown";
    if (outcome === "Committed") {
      this.localKdfSaltB64 = newSaltRes.value;
      this.localKdfParams = opts.newKdfParams;
      this.localWrappedVaultKey = newWrapped.value;
    }
    this.dispatch({
      kind: "PasswordChangeReply",
      opId,
      epoch,
      outcome,
      newPasswordVersion: outcome === "Committed" ? nextPwVer : null,
    });
    if (outcome === "Superseded") {
      this.pendingSignature = null;
      await this.enqueueStorage(() => this.store.persistPendingOp(null, "RequiresOnlineSignIn"));
    }
    await this.whenIdle();
    return { ok: true, ticket, signature, outcome,
      ...(data?.code === "invalid_current_password" ? { code: "invalid_current_password" } : {}) };
  }

  /** Complete fresh online sign-in recovery after A42 PasswordVersionChanged or B8 DisabledLocked. */
  completeOnlineReauth(opts: {
    readonly newDeviceAuthId: string;
    readonly newToken: string;
    readonly newPasswordVersion: number;
    readonly activeGeneration: number;
    readonly vaultKeyB64: Base64Bytes;
    readonly kdfSaltB64?: Base64Bytes;
    readonly wrappedVaultKey?: protocol_EncryptedEnvelope;
  }): ClientState {
    if (this.state.pendingOp?.opKind === "PasswordChange") return this.state;
    this.bearerToken = opts.newToken;
    this.vaultKeyB64 = opts.vaultKeyB64;
    if (opts.kdfSaltB64) this.localKdfSaltB64 = opts.kdfSaltB64;
    if (opts.wrappedVaultKey) this.localWrappedVaultKey = opts.wrappedVaultKey;
    this.dispatch({
      kind: "OnlineReauthSucceeded",
      newDeviceAuthId: opts.newDeviceAuthId,
      newPasswordVersion: opts.newPasswordVersion,
      activeGeneration: opts.activeGeneration,
    });
    return this.state;
  }

  /** A8/A9 voluntary offline sign-out (blocks with confirmation notice if local unsynced work exists). */
  signOut(draftCount: number, confirmDiscard: boolean): ClientState {
    this.dispatch({ kind: "SignOutRequested", draftCount, confirmDiscard });
    return this.state;
  }

  /** A9: Re-read live outbox & draft counts from storage immediately before showing sign-out warning. */
  async checkSignOutLive(): Promise<vault_domain_SignOutCheckResult> {
    await this.storageChain;
    const { outboxCount, draftCount } = await this.store.countLocalWork();
    return this.core.checkSignOutWarning(outboxCount, draftCount);
  }

  /** A8/A9: Recheck live counts immediately before removal and execute offline sign-out. */
  async signOutLive(confirmDiscard: boolean): Promise<{
    readonly state: ClientState;
    readonly check: vault_domain_SignOutCheckResult;
  }> {
    await this.storageChain;
    const { outboxCount, draftCount } = await this.store.countLocalWork();
    this.state = { ...this.state, outboxCount };
    const check = this.core.checkSignOutWarning(outboxCount, draftCount);
    this.dispatch({ kind: "SignOutRequested", draftCount, confirmDiscard });
    await this.whenIdle();
    return { state: this.state, check };
  }

  // --- Slice 1B: Unlocked In-WASM Cache, 7 Entry Types, A16 Banks, Search, Drafts, Generator & Timers ---

  /** A completed transfer alone cannot admit a vault: hydration skips unreadable rows. */
  async countUnreadableRecords(): Promise<number> {
    const { sessionEpoch, generation, lastSeq } = this.state;
    const [meta, rows] = await Promise.all([this.store.getMeta(), this.store.listEntries()]);
    const s = this.state;
    if (!this.vaultKeyB64 || s.mode !== "Unlocked" || s.sessionEpoch !== sessionEpoch ||
        s.generation !== generation || meta.generation !== generation || s.lastSeq !== lastSeq ||
        meta.lastSeq !== lastSeq || s.latestSavedServerSeq > lastSeq || s.activeSyncOpId != null ||
        s.pendingOp || s.outboxCount || s.syncPausedUpdate) throw new Error("initial_load_failed");
    let missing = 0;
    for (const row of rows) {
      if (row.isDeleted && row.opKind === "DeleteEntry") continue;
      const cached = row.opKind === "UpsertBank" ? this.decryptedBanks.get(row.entryId)
        : row.opKind === "UpsertEntry" ? this.decryptedEntries.get(row.entryId) : undefined;
      if (row.isDeleted || !row.envelope || !cached || cached.changeSeq !== row.changeSeq ||
          cached.payload.schemaVersion !== 1) missing++;
    }
    return missing;
  }

  /** Decrypt live entries, banks, and local drafts into in-memory caches while unlocked. */
  async hydrateUnlockedCache(): Promise<void> {
    if (!this.vaultKeyB64) {
      this.clearInMemorySecrets();
      return;
    }
    this.lockPolicy = await this.store.getLockPolicy();
    this.backupMeta = await this.store.getBackupReminderMeta();
    if (
      this.backupMeta.localConfirmedExport &&
      this.backupMeta.localConfirmedExport.generation === this.state.generation &&
      !this.state.localExport
    ) {
      this.state = { ...this.state, localExport: this.backupMeta.localConfirmedExport };
    }
    const [records, storedDrafts] = await Promise.all([
      this.store.listEntries(),
      this.store.listDrafts(),
    ]);
    this.decryptedEntries.clear();
    this.decryptedBanks.clear();
    this.decryptedDrafts.clear();

    for (const r of records) {
      if (r.isDeleted || !r.envelope) continue;
      const opened = this.core.openVaultEntry(
        this.vaultKeyB64,
        this.state.accountId,
        this.state.generation,
        r.entryId,
        r.opKind,
        r.envelope,
      );
      if (!opened.ok) continue;
      if (r.opKind === "UpsertBank") {
        const decoded = this.core.decodeVaultBank(opened.value);
        if (decoded.ok) {
          this.decryptedBanks.set(r.entryId, {
            bankId: r.entryId,
            changeSeq: r.changeSeq,
            payload: decoded.value,
          });
        }
      } else if (r.opKind === "UpsertEntry") {
        const decoded = this.core.decodeVaultEntry(opened.value);
        if (decoded.ok) {
          this.decryptedEntries.set(r.entryId, {
            entryId: r.entryId,
            changeSeq: r.changeSeq,
            editedAt: r.editedAt,
            payload: decoded.value,
          });
        }
      }
    }

    for (const d of storedDrafts) {
      const opened = this.core.openLocalDraft(
        this.vaultKeyB64,
        this.state.accountId,
        this.state.generation,
        d.draftId,
        d.envelope,
      );
      if (!opened.ok) continue;
      const parsedEntry = this.core.decodeVaultEntry(opened.value);
      if (!parsedEntry.ok) continue;
      this.decryptedDrafts.set(d.draftId, {
        draftId: d.draftId,
        targetEntryId: d.targetEntryId,
        baseServerVersion: d.baseServerVersion,
        updatedAt: d.updatedAt,
        entry: parsedEntry.value,
      });
    }
  }

  private buildBankPayloadMap(): Record<string, vault_domain_BankPayload> {
    const out: Record<string, vault_domain_BankPayload> = {};
    for (const [id, b] of this.decryptedBanks) {
      out[id] = b.payload;
    }
    return out;
  }

  /** R10: In-WASM EN/RU live search, type filter, favorites-first alphabetical ordering & recents. */
  searchVault(opts?: {
    readonly searchText?: string;
    readonly typeFilter?: vault_domain_EntryType | null;
    readonly favoritesOnly?: boolean;
  }): vault_domain_SearchResponse {
    if (!this.vaultKeyB64) {
      return { items: [], recents: [] };
    }
    const draftsMeta: vault_domain_DraftMeta[] = [...this.decryptedDrafts.values()].map((d) => ({
      draftId: d.draftId,
      targetEntryId: d.targetEntryId ?? null,
      baseServerVersion: d.baseServerVersion,
      updatedAt: d.updatedAt,
    }));
    return this.core.searchVault(
      [...this.decryptedEntries.values()],
      [...this.decryptedBanks.values()],
      draftsMeta,
      {
        searchText: opts?.searchText ?? "",
        typeFilter: opts?.typeFilter ?? null,
        favoritesOnly: opts?.favoritesOnly ?? false,
        recentEntryIds: [...this.recentEntryIds],
      },
    );
  }

  /** Open one decrypted entry detail view and record local-only recent access (never triggers sync). */
  async openEntryDetail(entryId: string): Promise<{
    readonly entry: vault_domain_IndexedEntry;
    readonly bankName: string | null;
    readonly bankArchived: boolean;
    readonly safeUrl: string | null;
    readonly draft: vault_domain_DraftPayload | null;
    readonly conflict: vault_domain_DraftConflictStatus;
  } | null> {
    if (!this.vaultKeyB64) return null;
    const entry = this.decryptedEntries.get(entryId);
    if (!entry) return null;

    // Update local-only recents MRU (never writes to IDB outbox or server)
    const prevIdx = this.recentEntryIds.indexOf(entryId);
    if (prevIdx >= 0) this.recentEntryIds.splice(prevIdx, 1);
    this.recentEntryIds.unshift(entryId);
    if (this.recentEntryIds.length > 16) this.recentEntryIds.length = 16;

    let bankName: string | null = null;
    let bankArchived = false;
    if (entry.payload.entryType === "PaymentCard" && entry.payload.card?.bankId) {
      const bank = this.decryptedBanks.get(entry.payload.card.bankId);
      if (bank) {
        bankName = bank.payload.name;
        bankArchived = bank.payload.archived;
      }
    }
    const safeUrl =
      entry.payload.entryType === "WebsiteLogin" && entry.payload.website
        ? this.core.validateSafeUrl(entry.payload.website.url)
        : null;

    let matchingDraft: vault_domain_DraftPayload | null = null;
    for (const d of this.decryptedDrafts.values()) {
      if (d.targetEntryId === entryId) {
        matchingDraft = d;
        break;
      }
    }
    const storedRow = await this.store.getEntry(entryId);
    const conflict: vault_domain_DraftConflictStatus = matchingDraft
      ? this.core.checkDraftConflict(
          {
            draftId: matchingDraft.draftId,
            targetEntryId: matchingDraft.targetEntryId ?? null,
            baseServerVersion: matchingDraft.baseServerVersion,
            updatedAt: matchingDraft.updatedAt,
          },
          storedRow
            ? { entryId: storedRow.entryId, isDeleted: storedRow.isDeleted, changeSeq: storedRow.changeSeq }
            : null,
        )
      : { kind: "Clean" };

    return { entry, bankName, bankArchived, safeUrl, draft: matchingDraft, conflict };
  }

  /** A16: Active banks first (alphabetical), then archived banks (alphabetical). */
  listManagedBanks(): readonly vault_domain_IndexedBank[] {
    if (!this.vaultKeyB64) return [];
    return this.core.listManagedBanks([...this.decryptedBanks.values()]);
  }

  /** A16: Selectable active banks for a PaymentCard form (plus archived bank if already linked). */
  listSelectableBanks(currentCardBankId: string | null): readonly vault_domain_BankChoice[] {
    if (!this.vaultKeyB64) return [];
    return this.core.listSelectableBanks([...this.decryptedBanks.values()], currentCardBankId);
  }

  /** A16: Keep ordinary edits and legacy archive/restore separate from deletion. */
  async saveBank(opts: {
    readonly bankId?: string | null;
    readonly name: string;
    readonly archived: boolean;
    readonly nowUtc?: string;
  }): Promise<{ readonly ok: true; readonly bankId: string } | { readonly ok: false; readonly code: string }> {
    if (!this.vaultKeyB64) return { ok: false, code: "vault_locked" };
    if (this.state.mode !== "Unlocked") return { ok: false, code: "edits_blocked" };
    const encoded = this.core.validateAndEncodeVaultBank({
      schemaVersion: 1,
      name: opts.name,
      archived: opts.archived,
    });
    if (!encoded.ok) return { ok: false, code: encoded.error };
    let bankId = opts.bankId ?? null;
    if (!bankId) {
      const idRes = this.core.generateNewUuid();
      if (!idRes.ok) return { ok: false, code: "rng_failed" };
      bankId = idRes.value;
    }
    const { sessionEpoch, generation } = this.state;
    const result = await this.commitMutation({
      kind: "SaveEntryRequested", entryId: bankId, opKind: "UpsertBank", plaintextJson: encoded.value,
      vaultKey: this.vaultKeyB64, nowUtc: opts.nowUtc ?? this.isoNow(),
    }, { createBank: opts.bankId == null, checkCurrent: () => this.checkWritable(sessionEpoch, generation) });
    return result.ok ? { ok: true, bankId } : result;
  }

  /** B11: a successful local commit queues a normal A5 delete. Offline peers may still have unseen links. */
  async deleteBank(bankId: string, expectedChangeSeq: number): Promise<MutationResult> {
    const { sessionEpoch, generation } = this.state;
    const checkReady = () => {
      this.checkWritable(sessionEpoch, generation);
      if (!this.online || this.state.activeSyncOpId != null || this.state.syncPausedUpdate) {
        throw new MutationRefused("bank_sync_required");
      }
    };
    try {
      checkReady();
      // Timestamps and a cleared backoff are not evidence that this attempt finished.
      const before = this.completedSyncs;
      this.triggerSync();
      await this.whenIdle();
      const lastSeq = this.state.lastSeq;
      const checkCurrent = () => {
        checkReady();
        if (this.completedSyncs !== before + 1 || this.consecutiveSyncErrors || this.state.outboxCount ||
            this.state.lastSeq !== lastSeq || this.state.latestSavedServerSeq > lastSeq) {
          throw new MutationRefused("bank_sync_required");
        }
      };
      checkCurrent();
      const [entries, drafts] = await Promise.all([this.store.listEntries(), this.store.listDrafts()]);
      checkCurrent();
      const target = entries.find(e => e.entryId === bankId);
      if (!target || target.isDeleted || target.opKind !== "UpsertBank" || target.changeSeq !== expectedChangeSeq) {
        return { ok: false, code: "bank_changed" };
      }
      this.checkBankUnused(bankId, entries, drafts);
      return this.commitMutation({ kind: "DeleteEntryRequested", entryId: bankId, nowUtc: this.isoNow() }, {
        checkCurrent, bankDeleteProof: { entries, drafts, lastSeq },
      });
    } catch (error) {
      return { ok: false, code: error instanceof MutationRefused ? error.message : "bank_usage_unknown" };
    }
  }

  // Hydration silently skips unreadable rows. For deletion every row must be accounted for,
  // including incomplete drafts with no title. Open before the write transaction, then compare ciphertext in it.
  private checkBankUnused(bankId: string, entries: readonly StoredEntryRecord[], drafts: readonly StoredDraftRecord[]): void {
    const key = this.vaultKeyB64;
    if (!key) throw new MutationRefused("vault_locked");
    const { accountId, generation } = this.state;
    const unknown = new MutationRefused("bank_usage_unknown");
    const checkCard = (json: string, code: string) => {
      const decoded = this.core.decodeVaultEntry(json);
      if (!decoded.ok || decoded.value.schemaVersion !== 1) throw unknown;
      const { card, entryType } = decoded.value;
      if ((entryType === "PaymentCard") !== !!card) throw unknown;
      if (card?.bankId === bankId) throw new MutationRefused(code);
    };
    for (const row of entries) {
      if (row.isDeleted && row.opKind === "DeleteEntry") continue;
      if (row.isDeleted || !row.envelope) throw unknown;
      const opened = this.core.openVaultEntry(key, accountId, generation, row.entryId, row.opKind, row.envelope);
      if (!opened.ok) throw unknown;
      if (row.opKind === "UpsertEntry") checkCard(opened.value, "bank_in_use_cards");
      else if (row.opKind === "UpsertBank") {
        const bank = this.core.decodeVaultBank(opened.value);
        if (!bank.ok || bank.value.schemaVersion !== 1) throw unknown;
      } else throw unknown;
    }
    for (const draft of drafts) {
      const opened = this.core.openLocalDraft(key, accountId, generation, draft.draftId, draft.envelope);
      if (!opened.ok || draft.targetEntryId === bankId) throw unknown;
      checkCard(opened.value, "bank_in_use_drafts");
    }
  }

  /** A7/A25/A26: Encrypt and persist a local-only draft (never synced, never exported). */
  async saveLocalDraft(
    draft: vault_domain_DraftPayload,
  ): Promise<{ readonly ok: true } | { readonly ok: false; readonly code: string }> {
    if (!this.vaultKeyB64) return { ok: false, code: "vault_locked" };
    const epoch = this.state.sessionEpoch;
    const entryJson = JSON.stringify(draft.entry);
    const sealed = this.core.sealLocalDraft(
      this.vaultKeyB64,
      this.state.accountId,
      this.state.generation,
      draft.draftId,
      entryJson,
    );
    if (!sealed.ok) return { ok: false, code: `draft_encrypt_${sealed.error}` };
    const rec: StoredDraftRecord = {
      draftId: draft.draftId,
      targetEntryId: draft.targetEntryId ?? null,
      baseServerVersion: draft.baseServerVersion,
      updatedAt: draft.updatedAt,
      envelope: sealed.value,
    };
    // Catch inside the queued task so the tracked chain does not rethrow at whenIdle().
    let persisted = false;
    await this.enqueueStorage(async () => {
      try {
        await this.store.saveDraft(rec);
        persisted = true;
      } catch {
        persisted = false;
      }
    });
    if (!persisted) {
      // B27: typed failure surfaced to caller; nothing cached so a retry starts clean.
      return { ok: false, code: "draft_storage_error" };
    }
    if (!this.vaultKeyB64 || epoch !== this.state.sessionEpoch) return { ok: false, code: "vault_locked" };
    this.decryptedDrafts.set(draft.draftId, draft);
    return { ok: true };
  }

  async discardDraft(draftId: string): Promise<void> {
    await this.enqueueStorage(async () => {
      await this.store.deleteDraft(draftId);
    });
    this.decryptedDrafts.delete(draftId);
  }

  getDecryptedDraft(draftId: string): vault_domain_DraftPayload | null {
    if (!this.vaultKeyB64) return null;
    return this.decryptedDrafts.get(draftId) ?? null;
  }

  /** A25/A26: List all preserved drafts with their current conflict status (including deleted entries). */
  async listDraftStatuses(): Promise<readonly vault_domain_DraftStatusItem[]> {
    if (!this.vaultKeyB64) return [];
    const allEntries = await this.store.listEntries();
    const summaries: vault_domain_SavedEntrySummary[] = allEntries.map((r) => ({
      entryId: r.entryId,
      isDeleted: r.isDeleted,
      changeSeq: r.changeSeq,
    }));
    const metas: vault_domain_DraftMeta[] = [...this.decryptedDrafts.values()].map((d) => ({
      draftId: d.draftId,
      targetEntryId: d.targetEntryId ?? null,
      baseServerVersion: d.baseServerVersion,
      updatedAt: d.updatedAt,
    }));
    return this.core.evaluateDraftStatuses(metas, summaries);
  }

  /**
   * A7/A16/A17/A25/A26: Validate, guard, encrypt, and atomically commit a draft entry
   * (deleting the draft inside the same IndexedDB transaction).
   */
  async saveDraftEntry(opts: {
    readonly draft: vault_domain_DraftPayload;
    readonly intent?: vault_domain_DraftSaveIntent;
    readonly acknowledgedServerVersion?: number | null;
    readonly nowUtc?: string;
  }): Promise<
    | { readonly ok: true; readonly entryId: string }
    | { readonly ok: false; readonly decision: vault_domain_DraftSaveDecision }
    | {
        readonly ok: false;
        readonly txConflict: "Outdated" | "Deleted" | "DraftAlreadyConsumed";
        readonly currentServerVersion: number;
      }
  > {
    if (!this.vaultKeyB64) {
      return { ok: false, decision: { kind: "Rejected", code: "vault_locked" } };
    }
    const intent = opts.intent ?? "NormalSave";
    const targetId = opts.draft.targetEntryId ?? null;
    const storedRow = targetId ? await this.store.getEntry(targetId) : null;
    const savedSummary: vault_domain_SavedEntrySummary | null = storedRow
      ? { entryId: storedRow.entryId, isDeleted: storedRow.isDeleted, changeSeq: storedRow.changeSeq }
      : null;
    const existingEntry = targetId ? (this.decryptedEntries.get(targetId)?.payload ?? null) : null;
    const banksMap = this.buildBankPayloadMap();
    const canMutate = this.state.mode === "Unlocked";

    // Pre-evaluate decision synchronously in AK0 to surface exact A25/A26 UI decisions cleanly
    const decision = this.core.planDraftSaveAction(
      canMutate,
      opts.draft,
      savedSummary,
      existingEntry,
      banksMap,
      intent,
      opts.acknowledgedServerVersion ?? null,
    );
    if (
      decision.kind === "Rejected" ||
      decision.kind === "RequireOutdatedConfirm" ||
      decision.kind === "RequireDeletedAction"
    ) {
      return { ok: false, decision };
    }

    // B5: register this operation's own outcome slot before dispatch.
    const draftId = opts.draft.draftId;
    const slot: GuardedSaveSlot = { outcome: null };
    const queue = this.guardedSaveSlots.get(draftId) ?? [];
    queue.push(slot);
    this.guardedSaveSlots.set(draftId, queue);
    try {
      // Route actual state transition & encryption through AK0 client_step -> CommitGuardedLocalSave
      this.dispatch({
        kind: "SaveDraftRequested",
        draft: opts.draft,
        saved: savedSummary,
        existingEntry,
        banks: banksMap,
        intent,
        acknowledgedServerVersion: opts.acknowledgedServerVersion ?? null,
        vaultKey: this.vaultKeyB64,
        nowUtc: opts.nowUtc ?? this.isoNow(),
      });
      await this.whenIdle();
    } finally {
      this.releaseGuardedSaveSlot(draftId, slot);
    }

    const outcome = slot.outcome as GuardedSaveOutcome | null;
    if (outcome?.kind === "Conflict") {
      return {
        ok: false,
        txConflict: outcome.conflict,
        currentServerVersion: outcome.currentServerVersion,
      };
    }
    if (outcome?.kind !== "Committed") {
      // Failed or never-committed write: no fallback success.
      return { ok: false, decision: { kind: "Rejected", code: outcome?.code ?? "local_storage_error" } };
    }
    // Commit is durable; a cache refresh failure must not turn it into a reported failure.
    if (this.vaultKeyB64) await this.hydrateUnlockedCache().catch(() => undefined);
    return { ok: true, entryId: outcome.entryId };
  }

  /** Offline CSPRNG password generator (discarded on lock/hide; zero history). */
  generatePassword(
    opts: crypto_format_PasswordGenOptions,
  ):
    | { readonly ok: true; readonly generated: crypto_format_GeneratedPassword }
    | { readonly ok: false; readonly code: string } {
    if (!this.vaultKeyB64) return { ok: false, code: "vault_locked" };
    const res = this.core.generateVaultPassword(opts);
    if (!res.ok) return { ok: false, code: res.error };
    this.lastGeneratedPasswordPreview = res.value;
    return { ok: true, generated: res.value };
  }

  getPasswordGeneratorPreview(): crypto_format_GeneratedPassword | null {
    return this.vaultKeyB64 ? this.lastGeneratedPasswordPreview : null;
  }

  clearPasswordGeneratorPreview(): void {
    this.lastGeneratedPasswordPreview = null;
  }

  // --- B12 / R7 Wall-Clock Lock Timers & Privacy Curtain ---

  getLockPolicy(): vault_domain_LockTimerPolicy {
    return { ...this.lockPolicy };
  }

  async setLockPolicy(
    policy: vault_domain_LockTimerPolicy,
  ): Promise<{ readonly ok: true } | { readonly ok: false; readonly code: string }> {
    const validated = this.core.validateVaultLockPolicy(policy);
    if (!validated.ok) return { ok: false, code: validated.error };
    let saved = false;
    await this.enqueueStorage(async () => {
      try {
        await this.store.setLockPolicy(validated.value);
        this.lockPolicy = validated.value;
        saved = true;
      } catch {
        // Keep the last durable timeout instead of silently extending it for this session.
      }
    });
    return saved ? { ok: true } : { ok: false, code: "lock_policy_storage_error" };
  }

  isPrivacyHidden(): boolean {
    return this.privacyHidden;
  }

  /** Record genuine user interaction (NEVER called by sync polling — A24). */
  recordUserActivity(nowMs?: number): vault_domain_LockTimerAction {
    const now = nowMs ?? this.now().getTime();
    // A throttled or sleeping tab may deliver the next keypress before the timer tick.
    const action = this.checkIdleTimer(now);
    if (this.vaultKeyB64 && !this.privacyHidden) this.lastUserActivityMs = now;
    return action;
  }

  /** B12/R7: Immediately hide secrets and discard transient generator previews / active OCR on app switch. */
  onVisibilityHidden(nowMs?: number): vault_domain_LockTimerAction {
    const t = nowMs ?? this.now().getTime();
    this.lastGeneratedPasswordPreview = null;
    if (this.state.activeOcrOpId !== null && this.state.activeOcrOpId !== undefined) {
      this.dispatch({ kind: "CardOcrCancelled" });
    } else {
      this.discardTransientOcrState();
      this.onOcrSuggestion?.(null);
    }
    if (!this.vaultKeyB64) {
      this.privacyHidden = false;
      this.hiddenSinceMs = null;
      return "StayUnlocked";
    }
    this.privacyHidden = true;
    this.hiddenSinceMs ??= t;
    const action = this.core.evaluateVaultLockTimers(
      this.lockPolicy,
      {
        lastUserActivityMs: this.lastUserActivityMs,
        hiddenSinceMs: this.hiddenSinceMs,
        isUnlocked: true,
      },
      t,
    );
    if (action === "LockBackgroundExpired" || action === "LockIdleExpired") {
      this.lock();
    }
    return action;
  }

  /**
   * B12/R7: Recheck wall-clock elapsed time on app return BEFORE unmasking.
   * Before timeout -> resumes same screen with edits intact & secrets masked.
   * After timeout -> locks immediately (preserving encrypted drafts in IDB).
   */
  onVisibilityVisible(nowMs?: number): vault_domain_LockTimerAction {
    const t = nowMs ?? this.now().getTime();
    if (!this.vaultKeyB64) {
      this.privacyHidden = false;
      this.hiddenSinceMs = null;
      return "StayUnlocked";
    }
    const action = this.core.evaluateVaultLockTimers(
      this.lockPolicy,
      {
        lastUserActivityMs: this.lastUserActivityMs,
        hiddenSinceMs: this.hiddenSinceMs,
        isUnlocked: true,
      },
      t,
    );
    if (action === "LockBackgroundExpired" || action === "LockIdleExpired") {
      this.lock();
      return action;
    }
    this.hiddenSinceMs = null;
    this.privacyHidden = false;
    // A24: Check for remote changes on app return (without resetting idle timer)
    this.triggerSync();
    return "StayUnlocked";
  }

  /** Periodic timer check; never resets `lastUserActivityMs`. */
  checkIdleTimer(nowMs?: number): vault_domain_LockTimerAction {
    const t = nowMs ?? this.now().getTime();
    if (!this.vaultKeyB64) return "StayUnlocked";
    const action = this.core.evaluateVaultLockTimers(
      this.lockPolicy,
      {
        lastUserActivityMs: this.lastUserActivityMs,
        hiddenSinceMs: this.hiddenSinceMs,
        isUnlocked: true,
      },
      t,
    );
    if (action === "LockBackgroundExpired" || action === "LockIdleExpired") {
      this.lock();
    }
    return action;
  }

  // --- A24 Sync Polling & Backoff ---

  getSyncProgress() {
    return { lastSyncAt: this.lastSyncAt, failed: this.consecutiveSyncErrors > 0 };
  }

  private completeSync(epoch: number): void {
    const s = this.state;
    if (s.sessionEpoch !== epoch || s.mode !== "Unlocked" || s.syncPausedUpdate || s.pendingOp ||
        s.activeSyncOpId != null || s.outboxCount !== 0 || !this.vaultKeyB64) return;
    this.completedSyncs++;
    this.lastSyncAt = this.isoNow();
    this.lastErrorCode = null;
    this.consecutiveSyncErrors = 0;
    this.onStateChange?.(s);
  }

  getConsecutiveSyncErrors(): number {
    return this.consecutiveSyncErrors;
  }

  getNextPollDelayMs(): number {
    return this.core.nextSyncPollDelayMs(this.consecutiveSyncErrors);
  }

  /** A24: 60-second unlocked poll tick (never resets idle lock timer!). */
  pollTick(): void {
    this.triggerSync();
  }

  /** A24: Explicit Sync Now button resets error backoff and triggers sync. */
  triggerSyncNow(): void {
    this.consecutiveSyncErrors = 0;
    this.triggerSync();
  }

  // --- Slice 1C: Versioned Backups (A12/A13/A41/B6), Online Restore (A18/A17/A22), Reminders (§5/B5) & Diagnostics (B3/R11) ---

  getBackupMeta(): BackupReminderMeta {
    return { ...this.backupMeta };
  }

  getPendingExportConfirmation(): {
    readonly watermark: protocol_BackupWatermark;
    readonly createdAt: string;
  } | null {
    return this.pendingExportConfirmation;
  }

  /** A13: Verify fresh master password offline against local wrapped vault key (never requires network). */
  async verifyFreshMasterPasswordOffline(opts: {
    readonly password: string;
    readonly kdfWasmSource: BufferSource | WebAssembly.Module;
    readonly kdfSaltB64?: Base64Bytes;
    readonly kdfParams?: KdfParams;
  }): Promise<boolean> {
    if (!this.vaultKeyB64 || this.state.pendingOp?.opKind === "PasswordChange") return false;
    const { sessionEpoch, passwordVersion } = this.state;
    const saltBytes = opts.kdfSaltB64
      ? base64ToBytes(opts.kdfSaltB64)
      : this.localKdfSaltB64
        ? base64ToBytes(this.localKdfSaltB64)
        : new TextEncoder().encode(this.state.accountId.slice(0, 16));
    const params: KdfParams = opts.kdfParams ?? this.localKdfParams ?? { memoryKib: 32768, iterations: 2, parallelism: 1 };
    const kdf = await deriveArgon2idDisposable(opts.kdfWasmSource, opts.password, saltBytes, params);
    const kdfB64 = bytesToBase64(kdf.key);
    kdf.key.fill(0);
    if (this.state.sessionEpoch !== sessionEpoch || this.state.passwordVersion !== passwordVersion) return false;
    const kekRes = this.core.deriveAccountKek(kdfB64, this.state.accountId);
    if (!kekRes.ok) return false;
    if (this.localWrappedVaultKey) {
      const unwrapped = this.core.unwrapAccountVaultKey(
        kekRes.value,
        this.state.accountId,
        this.state.passwordVersion,
        this.localWrappedVaultKey,
      );
      return unwrapped.ok && unwrapped.value === this.vaultKeyB64;
    }
    return kekRes.value === this.vaultKeyB64;
  }

  private hasMissingCardBank(): boolean {
    for (const { payload } of this.decryptedEntries.values()) {
      const bankId = payload.card?.bankId;
      if (bankId && !this.decryptedBanks.has(bankId)) return true;
    }
    return false;
  }

  /**
   * A12/A13/§5: Export plaintext JSON backup offline (excludes drafts, outbox, credentials).
   * Freezes export watermark BEFORE user confirms file save; never confirms on export creation alone.
   */
  exportPlaintextBackup(opts: {
    readonly freshAuthVerified: boolean;
    readonly plaintextWarningAccepted: boolean;
    readonly nowUtc?: string;
  }):
    | { readonly ok: true; readonly exported: backup_format_BackupExportResult }
    | { readonly ok: false; readonly code: string } {
    if (!this.vaultKeyB64) return { ok: false, code: "vault_locked" };
    if (this.state.pendingOp?.opKind === "PasswordChange") return { ok: false, code: "edits_blocked" };
    if (!opts.freshAuthVerified) return { ok: false, code: "fresh_auth_required" };
    if (!opts.plaintextWarningAccepted) return { ok: false, code: "plaintext_warning_required" };
    if (this.hasMissingCardBank()) return { ok: false, code: "backup_missing_bank" };
    const nowStr = opts.nowUtc ?? this.isoNow();
    const res = this.core.exportVaultBackupPlaintext(
      [...this.decryptedEntries.values()],
      [...this.decryptedBanks.values()],
      this.state.generation,
      this.state.lastSeq,
      this.state.outboxMaxSeq,
      nowStr,
    );
    if (!res.ok) return { ok: false, code: res.error };
    this.pendingExportConfirmation = {
      watermark: res.value.watermark,
      createdAt: res.value.createdAt,
    };
    return { ok: true, exported: res.value };
  }

  /**
   * A12/A13/A41/§5: Export encrypted v1 JSON backup offline with independent double-entry file password.
   * Freezes export watermark BEFORE user confirms file save; never confirms on download start alone.
   */
  async exportEncryptedBackup(opts: {
    readonly freshAuthVerified: boolean;
    readonly filePassword: string;
    readonly confirmFilePassword: string;
    readonly kdfWasmSource: BufferSource | WebAssembly.Module;
    readonly kdfParams?: KdfParams;
    readonly nowUtc?: string;
  }): Promise<
    | { readonly ok: true; readonly exported: backup_format_BackupExportResult }
    | { readonly ok: false; readonly code: string }
  > {
    if (!this.vaultKeyB64) return { ok: false, code: "vault_locked" };
    if (!opts.freshAuthVerified) return { ok: false, code: "fresh_auth_required" };
    const { sessionEpoch, passwordVersion } = this.state;
    const blocked = () => !this.vaultKeyB64 || this.state.sessionEpoch !== sessionEpoch ||
      this.state.passwordVersion !== passwordVersion || this.state.pendingOp?.opKind === "PasswordChange";
    if (blocked()) return { ok: false, code: "edits_blocked" };
    const pwCheck = this.core.checkNewBackupPassword(opts.filePassword, opts.confirmFilePassword);
    if (!pwCheck.ok) return { ok: false, code: pwCheck.error };
    if (this.hasMissingCardBank()) return { ok: false, code: "backup_missing_bank" };

    const saltRes = this.core.generateNewKdfSalt();
    if (!saltRes.ok) return { ok: false, code: "rng_failed" };
    const params: KdfParams = opts.kdfParams ?? { memoryKib: 32768, iterations: 3, parallelism: 1 };
    const kdf = await deriveArgon2idDisposable(
      opts.kdfWasmSource,
      opts.filePassword,
      base64ToBytes(saltRes.value),
      params,
    );
    const kdfB64 = bytesToBase64(kdf.key);
    kdf.key.fill(0);

    const nowStr = opts.nowUtc ?? this.isoNow();
    if (blocked()) return { ok: false, code: "edits_blocked" };
    // A pull may have changed a bank while the asynchronous file key was derived.
    if (this.hasMissingCardBank()) return { ok: false, code: "backup_missing_bank" };
    const res = this.core.exportVaultBackupEncrypted(
      [...this.decryptedEntries.values()],
      [...this.decryptedBanks.values()],
      this.state.generation,
      this.state.lastSeq,
      this.state.outboxMaxSeq,
      nowStr,
      kdfB64,
      saltRes.value,
      params.memoryKib,
      params.iterations,
      params.parallelism,
    );
    if (!res.ok) return { ok: false, code: res.error };
    this.pendingExportConfirmation = {
      watermark: res.value.watermark,
      createdAt: res.value.createdAt,
    };
    return { ok: true, exported: res.value };
  }

  /**
   * §5 / B5 / R8: Confirm that the user saved the previously exported backup file.
   * Uses the frozen watermark captured at export creation time (closing the Zoom Out #5 race!).
   */
  async confirmSavedBackupExport(opts?: {
    readonly watermark?: protocol_BackupWatermark;
    readonly createdAt?: string;
    readonly nowUtc?: string;
  }): Promise<{ readonly ok: true } | { readonly ok: false; readonly code: string }> {
    const wm = opts?.watermark ?? this.pendingExportConfirmation?.watermark ?? null;
    const createdAt = opts?.createdAt ?? this.pendingExportConfirmation?.createdAt ?? this.isoNow();
    if (!wm) return { ok: false, code: "no_pending_export" };
    const nowStr = opts?.nowUtc ?? this.isoNow();
    this.pendingExportConfirmation = null;

    this.backupMeta = await this.store.updateBackupReminderMeta({
      lastConfirmedBackupAt: nowStr,
      lastConfirmedBackupCreatedAt: createdAt,
      snoozedUntil: null,
      localConfirmedExport: wm,
    });
    this.dispatch({ kind: "BackupExportConfirmed", watermark: wm, nowUtc: nowStr });
    await this.whenIdle();
    return { ok: true };
  }

  /** A12 / B6: Offline inspection of backup header (never mutates vault). */
  inspectBackupHeader(fileJson: string): backup_format_BackupHeaderInfo {
    return this.core.inspectBackupFileHeader(fileJson);
  }

  /**
   * A12 / A41 / B6: Full offline validation of encrypted v1, plaintext v1, or legacy v0 backup files.
   * Never mutates the vault, never queues a restore, and honors the file's original password/format
   * without enforcing newer A41 creation rules.
   */
  async validateBackupOffline(opts: {
    readonly fileJson: string;
    readonly filePassword?: string;
    readonly kdfWasmSource?: BufferSource | WebAssembly.Module;
  }): Promise<
    | { readonly ok: true; readonly backup: backup_format_ValidatedBackup }
    | { readonly ok: false; readonly code: string }
  > {
    if (!this.vaultKeyB64) return { ok: false, code: "vault_locked" };
    const header = this.core.inspectBackupFileHeader(opts.fileJson);
    if (header.kind === "Invalid") {
      return { ok: false, code: header.code };
    }
    if (header.kind === "Plaintext") {
      const res = this.core.validateVaultBackupPlaintext(opts.fileJson);
      return res.ok ? { ok: true, backup: res.value } : { ok: false, code: res.error };
    }
    if (!opts.filePassword) return { ok: false, code: "backup_password_required" };
    if (!opts.kdfWasmSource) return { ok: false, code: "kdf_wasm_required" };
    const kdf = await deriveArgon2idDisposable(
      opts.kdfWasmSource,
      opts.filePassword,
      base64ToBytes(header.kdfSalt),
      {
        memoryKib: header.kdfMemoryKib,
        iterations: header.kdfIterations,
        parallelism: header.kdfParallelism,
      },
    );
    const kdfB64 = bytesToBase64(kdf.key);
    kdf.key.fill(0);
    const res = this.core.validateVaultBackupEncrypted(opts.fileJson, kdfB64);
    return res.ok ? { ok: true, backup: res.value } : { ok: false, code: res.error };
  }

  /**
   * A12/A13/A17/A18/A22/B5: Execute online staged restore from an offline-validated backup.
   * Requires unlocked vault, connectivity, explicit loss-warning confirmation, and A13 fresh master password.
   */
  async startRestoreFromValidatedBackup(opts: {
    readonly backup: backup_format_ValidatedBackup;
    readonly lossWarningAccepted: boolean;
    readonly currentPassword?: string;
    readonly kdfWasmSource?: BufferSource | WebAssembly.Module;
    readonly currentKdfSaltB64?: Base64Bytes;
    readonly currentKdfParams?: KdfParams;
    readonly faults?: RestoreFaultOptions;
    readonly pauseBeforeActivateForTest?: () => Promise<void>;
  }): Promise<ValidatedRestoreResult> {
    if (!this.vaultKeyB64) return { outcome: "Rejected", code: "vault_locked" };
    if (this.state.mode !== "Unlocked") return { outcome: "Rejected", code: "edits_blocked" };
    if (!this.online) return { outcome: "Rejected", code: "offline_restore_not_allowed" };
    if (!opts.lossWarningAccepted) return { outcome: "Rejected", code: "loss_warning_required" };

    // A13: Fresh master-password verifier (device auth NEVER accepted for restore!)
    let currentAuthVerifier: string | undefined;
    if (opts.currentPassword !== undefined) {
      if (!opts.kdfWasmSource) return { outcome: "Rejected", code: "kdf_wasm_required" };
      const saltB64 = opts.currentKdfSaltB64 ?? this.localKdfSaltB64;
      if (!saltB64) return { outcome: "Rejected", code: "missing_kdf_salt" };
      const params: KdfParams = opts.currentKdfParams ?? {
        memoryKib: 32768,
        iterations: 3,
        parallelism: 1,
      };
      const kdf = await deriveArgon2idDisposable(
        opts.kdfWasmSource,
        opts.currentPassword,
        base64ToBytes(saltB64),
        params,
      );
      const vRes = this.core.deriveAccountAuthVerifier(bytesToBase64(kdf.key), this.state.accountId);
      kdf.key.fill(0);
      if (!vRes.ok) return { outcome: "Rejected", code: "kdf_derive_failed" };
      currentAuthVerifier = vRes.value;
    }

    // Build staged records for ALL active + archived banks AND all entries
    const stageItems: RestoreStageInput[] = [];
    for (const b of opts.backup.banks) {
      const encBank = this.core.validateAndEncodeVaultBank({
        schemaVersion: 1,
        name: b.name,
        archived: b.archived,
      });
      if (!encBank.ok) return { outcome: "Rejected", code: encBank.error };
      stageItems.push({
        entryId: b.bankId,
        opKind: "UpsertBank",
        plaintextJson: encBank.value,
        editedAt: b.editedAt,
      });
    }
    const bankMap: Record<string, vault_domain_BankPayload> = {};
    for (const b of opts.backup.banks) {
      bankMap[b.bankId] = { schemaVersion: 1, name: b.name, archived: b.archived };
    }
    for (const e of opts.backup.entries) {
      const encEntry = this.core.validateAndEncodeVaultEntry(e.payload, bankMap, e.payload);
      if (!encEntry.ok) return { outcome: "Rejected", code: encEntry.error };
      stageItems.push({
        entryId: e.entryId,
        opKind: "UpsertEntry",
        plaintextJson: encEntry.value,
        editedAt: e.editedAt,
      });
    }

    const ticketResp = await this.apiJson<{ ticket: protocol_OpTicket; signature: string }>(
      "POST",
      "/api/ops/ticket",
      { opKind: "Restore" },
    );
    if (!ticketResp.ok) {
      this.lastErrorCode = `TICKET_${ticketResp.status}`;
      return { outcome: "Rejected", code: `ticket_failed_${ticketResp.status}` };
    }
    const { ticket, signature } = ticketResp.data;
    const targetGen = ticket.baseGeneration + 1;

    this.pendingSignature = signature;
    this.dispatch({ kind: "RestoreSubmitted", ticket });
    await this.whenIdle();

    for (let i = 0; i < stageItems.length; i += 50) {
      const slice = stageItems.slice(i, i + 50);
      const stagedBatch = slice.map((e) => {
        const sealed = this.core.sealVaultEntry(
          this.vaultKeyB64!,
          this.state.accountId,
          targetGen,
          e.entryId,
          e.opKind,
          e.plaintextJson,
        );
        if (!sealed.ok) throw new Error(`Seal failed during restore staging: ${sealed.error}`);
        return {
          entryId: e.entryId,
          opKind: e.opKind,
          isDeleted: false,
          editedAt: e.editedAt,
          envelope: sealed.value,
        };
      });
      const stageResp = await this.apiJson("POST", "/api/restore/stage", {
        ticket,
        signature,
        entries: stagedBatch,
      });
      if (!stageResp.ok) {
        this.lastErrorCode = `RESTORE_STAGE_${stageResp.status}`;
        return { outcome: "StillUnknown", ticket, signature };
      }
    }

    if (opts.pauseBeforeActivateForTest) {
      await opts.pauseBeforeActivateForTest();
    }

    this.pendingA18Restore = {
      ticket,
      signature,
      expectedCount: stageItems.length,
      sourceBackupCreatedAt: opts.backup.createdAt,
    };

    return this.executeRestoreActivate({
      ticket,
      signature,
      expectedCount: stageItems.length,
      sourceBackupCreatedAt: opts.backup.createdAt,
      currentAuthVerifier,
      faults: opts.faults,
    });
  }

  /** A18: User clicks "Restore anyway" bound to the newly observed content_revision. */
  async reconfirmRestoreAfterRevisionChange(opts: {
    readonly currentContentRevision: number;
    readonly currentPassword?: string;
    readonly kdfWasmSource?: BufferSource | WebAssembly.Module;
    readonly currentKdfSaltB64?: Base64Bytes;
    readonly currentKdfParams?: KdfParams;
  }): Promise<ValidatedRestoreResult> {
    if (!this.pendingA18Restore) {
      return { outcome: "Rejected", code: "no_pending_restore_to_reconfirm" };
    }
    let currentAuthVerifier: string | undefined;
    if (opts.currentPassword !== undefined) {
      if (!opts.kdfWasmSource) return { outcome: "Rejected", code: "kdf_wasm_required" };
      const saltB64 = opts.currentKdfSaltB64 ?? this.localKdfSaltB64;
      if (!saltB64) return { outcome: "Rejected", code: "missing_kdf_salt" };
      const params: KdfParams = opts.currentKdfParams ?? {
        memoryKib: 32768,
        iterations: 3,
        parallelism: 1,
      };
      const kdf = await deriveArgon2idDisposable(
        opts.kdfWasmSource,
        opts.currentPassword,
        base64ToBytes(saltB64),
        params,
      );
      const vRes = this.core.deriveAccountAuthVerifier(bytesToBase64(kdf.key), this.state.accountId);
      kdf.key.fill(0);
      if (!vRes.ok) return { outcome: "Rejected", code: "kdf_derive_failed" };
      currentAuthVerifier = vRes.value;
    }
    return this.executeRestoreActivate({
      ...this.pendingA18Restore,
      reconfirmedContentRevision: opts.currentContentRevision,
      currentAuthVerifier,
    });
  }

  /** A18/A22: Cancel a pending or RevisionChanged restore, deleting staged rows and lifting read-only. */
  async cancelPendingRestore(): Promise<void> {
    this.pendingA18Restore = null;
    if (!this.state.pendingOp || this.state.pendingOp.opKind !== "Restore") return;
    this.triggerSyncNow();
    await this.whenIdle();
  }

  private async executeRestoreActivate(opts: {
    readonly ticket: protocol_OpTicket;
    readonly signature: string;
    readonly expectedCount: number;
    readonly sourceBackupCreatedAt: string;
    readonly currentAuthVerifier?: string;
    readonly reconfirmedContentRevision?: number;
    readonly faults?: RestoreFaultOptions;
  }): Promise<ValidatedRestoreResult> {
    const opId = this.state.nextOpSeq;
    const epoch = this.state.sessionEpoch;

    if (opts.faults?.dropBeforeActivate) {
      this.dispatch({
        kind: "RestoreActivateReply",
        opId,
        epoch,
        outcome: "StillUnknown",
        newGeneration: null,
      });
      await this.whenIdle();
      return { outcome: "StillUnknown", ticket: opts.ticket, signature: opts.signature };
    }

    const actResp = await this.apiJson<{
      outcome?: protocol_OpOutcomeKind;
      reason?: string;
      code?: string;
      newGeneration?: number | null;
      currentContentRevision?: number;
    }>("POST", "/api/restore/activate", {
      ticket: opts.ticket,
      signature: opts.signature,
      expectedCount: opts.expectedCount,
      currentAuthVerifier: opts.currentAuthVerifier,
      reconfirmedContentRevision: opts.reconfirmedContentRevision,
      sourceBackupCreatedAt: opts.sourceBackupCreatedAt,
    });

    if (actResp.status === 401) {
      this.lastErrorCode = "RESTORE_AUTH_FAILED";
      await this.cancelPendingRestore();
      return { outcome: "AuthFailed" };
    }

    if (opts.faults?.dropReplyAfterActivate) {
      this.dispatch({
        kind: "RestoreActivateReply",
        opId,
        epoch,
        outcome: "StillUnknown",
        newGeneration: null,
      });
      await this.whenIdle();
      return { outcome: "StillUnknown", ticket: opts.ticket, signature: opts.signature };
    }

    if (actResp.data?.reason === "revision_changed" && typeof actResp.data.currentContentRevision === "number") {
      // A18: Keep live vault untouched & staged rows ready; require explicit Cancel vs Restore anyway!
      return {
        outcome: "RevisionChanged",
        currentContentRevision: actResp.data.currentContentRevision,
        ticket: opts.ticket,
        signature: opts.signature,
      };
    }

    const outcome: protocol_OpOutcomeKind = actResp.data?.outcome ?? "StillUnknown";
    if (outcome === "Committed" && typeof actResp.data?.newGeneration === "number") {
      this.pendingA18Restore = null;
      const nowStr = this.isoNow();
      // B5: Treat restored data as covered, reset snooze, start fresh cycle from restore keeping source file date separate!
      this.backupMeta = await this.store.updateBackupReminderMeta({
        lastRestoreAt: nowStr,
        lastRestoreSourceCreatedAt: opts.sourceBackupCreatedAt,
        snoozedUntil: null,
        localConfirmedExport: null,
      });
      this.dispatch({
        kind: "RestoreActivateReply",
        opId,
        epoch,
        outcome: "Committed",
        newGeneration: actResp.data.newGeneration,
      });
      await this.whenIdle();
      // Align restoreBaselineSeq & serverCoveredSeq with the restored generation's initial item count
      this.state = {
        ...this.state,
        restoreBaselineSeq: opts.expectedCount,
        serverCoveredSeq: Math.max(this.state.serverCoveredSeq, opts.expectedCount),
      };
      await this.hydrateUnlockedCache();
      return { outcome: "Committed", newGeneration: actResp.data.newGeneration };
    }

    if (outcome === "Superseded") {
      this.pendingA18Restore = null;
      this.dispatch({
        kind: "RestoreActivateReply",
        opId,
        epoch,
        outcome: "Superseded",
        newGeneration: actResp.data?.newGeneration ?? null,
      });
      await this.whenIdle();
      return { outcome: "Superseded", newGeneration: actResp.data?.newGeneration ?? null };
    }

    if (outcome === "DefinitivelyNotCommitted") {
      this.pendingA18Restore = null;
      this.dispatch({
        kind: "RestoreActivateReply",
        opId,
        epoch,
        outcome: "DefinitivelyNotCommitted",
        newGeneration: null,
      });
      await this.whenIdle();
      return { outcome: "DefinitivelyNotCommitted", reason: actResp.data?.reason ?? "rejected" };
    }

    this.dispatch({
      kind: "RestoreActivateReply",
      opId,
      epoch,
      outcome: "StillUnknown",
      newGeneration: null,
    });
    await this.whenIdle();
    return { outcome: "StillUnknown", ticket: opts.ticket, signature: opts.signature };
  }

  /** §5 / B5 / R8: Evaluate 7-day in-app backup reminder decision via AK0. */
  evaluateBackupReminder(nowUtc?: string): backup_format_BackupReminderDecision {
    const hasSavedEntries = this.decryptedEntries.size > 0 || this.decryptedBanks.size > 0;
    return this.core.evaluateVaultBackupReminder(
      {
        hasSavedEntries,
        isCovered: this.isBackupCovered(),
        firstSavedAt: this.backupMeta.firstSavedAt,
        lastConfirmedBackupAt: this.backupMeta.lastConfirmedBackupAt,
        lastRestoreAt: this.backupMeta.lastRestoreAt,
        snoozedUntil: this.backupMeta.snoozedUntil,
      },
      nowUtc ?? this.isoNow(),
    );
  }

  /** B5 / R8: Postpone backup reminder for exactly one week (7 days). */
  async snoozeBackupReminder(nowUtc?: string): Promise<string> {
    const until = this.core.computeBackupReminderSnoozeUntil(nowUtc ?? this.isoNow());
    this.backupMeta = await this.store.updateBackupReminderMeta({ snoozedUntil: until });
    return until;
  }

  /** Sync account-level backup & restore metadata (last backup date, restore date) from Worker. */
  async syncBackupMetaFromServer(): Promise<void> {
    if (!this.online) return;
    try {
      const res = await this.apiJson<{
        activeGeneration: number;
        lastBackupGen: number;
        lastBackupCoveredSeq: number;
        lastBackupAt: string | null;
        lastBackupCreatedAt: string | null;
        lastRestoreAt: string | null;
        lastRestoreSourceCreatedAt: string | null;
      }>("GET", "/api/backup/meta");
      if (!res.ok || !res.data) return;
      const d = res.data;
      const patch: Partial<BackupReminderMeta> = {
        ...(d.lastBackupAt ? { lastConfirmedBackupAt: d.lastBackupAt } : {}),
        ...(d.lastBackupCreatedAt ? { lastConfirmedBackupCreatedAt: d.lastBackupCreatedAt } : {}),
        ...(d.lastRestoreAt ? { lastRestoreAt: d.lastRestoreAt } : {}),
        ...(d.lastRestoreSourceCreatedAt
          ? { lastRestoreSourceCreatedAt: d.lastRestoreSourceCreatedAt }
          : {}),
      };
      if (Object.keys(patch).length > 0) {
        this.backupMeta = await this.store.updateBackupReminderMeta(patch);
      }
      if (d.lastBackupGen === this.state.generation && d.lastBackupCoveredSeq > this.state.serverCoveredSeq) {
        this.state = { ...this.state, serverCoveredSeq: d.lastBackupCoveredSeq };
      }
    } catch {
      // non-fatal best-effort metadata refresh
    }
  }

  /** Probe /api/health to populate service WASM revision in local diagnostics (zero secrets). */
  async refreshServiceHealth(): Promise<void> {
    if (!this.online) return;
    try {
      const res = await this.apiJson<{ ok?: boolean; wasmSha256?: string }>("GET", "/api/health");
      if (res.ok && typeof res.data?.wasmSha256 === "string") {
        this.serviceWasmSha256 = res.data.wasmSha256.slice(0, 12);
      }
    } catch {
      // ignore offline health check errors
    }
  }

  /** A20/A21: Retry an interrupted local wipe until storage is completely removed. */
  isWipeIncomplete(): boolean {
    return this.pendingWipeIncomplete;
  }

  async retryPendingWipe(): Promise<boolean> {
    if (!this.pendingWipeIncomplete) return true;
    try {
      await this.store.wipeAccount();
      this.pendingWipeIncomplete = false;
      this.lastErrorCode = null;
      return true;
    } catch {
      this.lastErrorCode = "WIPE_INTERRUPTED";
      return false;
    }
  }

  /** B3 / R11 / R5: Local-only technical diagnostics snapshot — strictly ZERO secrets or IDs. */
  async getDiagnosticsSnapshot(): Promise<DiagnosticsSnapshot> {
    const { outboxCount, draftCount } = await this.store.countLocalWork();
    return {
      appVersion: this.appVersion,
      clientWasmSha256: this.core.wasmSha256.slice(0, 12),
      serviceWasmSha256: this.serviceWasmSha256,
      clientSyncVersion: this.state.clientSyncVersion,
      mode: this.state.mode,
      generation: this.state.generation,
      lastSeq: this.state.lastSeq,
      outboxCount,
      draftCount,
      nextPollDelayMs: this.getNextPollDelayMs(),
      lastSyncAt: this.lastSyncAt,
      lastErrorCode: this.lastErrorCode,
      backupCovered: this.isBackupCovered(),
      lastConfirmedBackupAt: this.backupMeta.lastConfirmedBackupAt,
      lastConfirmedBackupCreatedAt: this.backupMeta.lastConfirmedBackupCreatedAt,
      lastRestoreAt: this.backupMeta.lastRestoreAt,
      lastRestoreSourceCreatedAt: this.backupMeta.lastRestoreSourceCreatedAt,
    };
  }

  // --- Gate 2: Offline Bilingual Card OCR (A1/A3/A16/B12/R7) ---

  /** Submit a transient RGBA card image (front or back) for offline Latin+Cyrillic OCR via emit/receive. */
  startCardOcrScan(image: CardOcrImageBuffer, sideHint?: "front" | "back"): void {
    if (this.queuedOcrInput) {
      this.queuedOcrInput.image.rgba.fill(0);
    }
    this.queuedOcrInput = { image, sideHint };
    this.dispatch({ kind: "CardOcrRequested" });
    // If AK0 rejected the request (e.g. locked or read-only), wipe the transient image immediately!
    if (this.queuedOcrInput) {
      this.queuedOcrInput.image.rgba.fill(0);
      this.queuedOcrInput = null;
    }
  }

  /** Cancel any in-flight OCR worker and discard unconfirmed suggestions immediately (B12/R7). */
  cancelCardOcrScan(): void {
    this.dispatch({ kind: "CardOcrCancelled" });
  }

  /** Discard unconfirmed OCR suggestions without cancelling vault edits. */
  clearCardOcrSuggestion(): void {
    this.pendingCardOcrSuggestion = null;
    this.lastOcrMetrics = null;
    this.onOcrSuggestion?.(null);
  }

  getPendingCardOcrSuggestion(): card_ocr_CardOcrSuggestion | null {
    return this.vaultKeyB64 ? this.pendingCardOcrSuggestion : null;
  }

  getLastOcrMetrics(): {
    readonly inferenceMs: number;
    readonly peakWorkingBytes: number;
    readonly engineName: string;
  } | null {
    return this.lastOcrMetrics;
  }

  // --- Gate 2: Optional Device Authentication (A13/A14/A15/A27/A42/A43/B8) ---

  /** Hydrate persisted A14/A15 device-auth enrollment state from account-scoped IDB (offline safe). */
  async hydrateDeviceAuthState(): Promise<StoredDeviceAuthEnrollment | null> {
    const rec = await this.store.getDeviceAuthEnrollment();
    const validForDevice =
      rec !== null && rec.deviceAuthId === this.state.deviceAuthId;
    this.deviceAuthEnrolled = validForDevice;
    this.state = {
      ...this.state,
      deviceAuthEnrolled: validForDevice,
      deviceAuthPwVersion: validForDevice ? rec!.passwordVersion : null,
    };
    return validForDevice ? rec : null;
  }

  /** Central AK0 policy check for any device-auth action (blocks restore/pw-change/revoke/delete/sign-in). */
  canUseDeviceAuthForAction(
    action: DeviceAuthAction,
    environmentVerified: boolean,
  ): { readonly ok: true } | { readonly ok: false; readonly code: string } {
    const res = this.core.evaluateDeviceAuthAction(this.state, action, environmentVerified);
    return res.ok ? { ok: true } : { ok: false, code: res.error };
  }

  /**
   * A14/A15 Step 1: Begin device-auth enrollment (requires unlocked vault, verified environment,
   * fresh master password, and OS PIN risk disclosure). Returns an epoch-fenced opId + random PRF salt.
   */
  async requestDeviceAuthEnroll(opts: {
    readonly environmentVerified: boolean;
    readonly pinRiskDisclosed: boolean;
    readonly freshMasterPwVerified?: boolean;
    readonly masterPassword?: string;
    readonly kdfWasmSource?: BufferSource | WebAssembly.Module;
  }): Promise<
    | { readonly ok: true; readonly opId: number; readonly epoch: number; readonly prfSaltB64: Base64Bytes }
    | { readonly ok: false; readonly code: string }
  > {
    let pwOk = opts.freshMasterPwVerified === true;
    if (opts.masterPassword !== undefined) {
      if (!opts.kdfWasmSource) return { ok: false, code: "kdf_wasm_required" };
      pwOk = await this.verifyFreshMasterPasswordOffline({
        password: opts.masterPassword,
        kdfWasmSource: opts.kdfWasmSource,
      });
    }
    this.pendingDeviceAuthEnrollOp = null;
    const prevNotifLen = this.notifications.length;
    this.dispatch({
      kind: "DeviceAuthEnrollRequested",
      environmentVerified: opts.environmentVerified,
      freshMasterPwVerified: pwOk,
      pinRiskDisclosed: opts.pinRiskDisclosed,
    });
    const op = this.pendingDeviceAuthEnrollOp as { readonly opId: number; readonly epoch: number } | null;
    if (!op) {
      const errCode = this.notifications[prevNotifLen] ?? "device_auth_enroll_rejected";
      return { ok: false, code: errCode };
    }
    const saltRes = this.core.generateNewVaultKey(); // 32 random bytes for WebAuthn PRF salt
    if (!saltRes.ok) {
      this.dispatch({ kind: "DeviceAuthEnrollCompleted", opId: op.opId, epoch: op.epoch, ok: false });
      return { ok: false, code: "rng_failed" };
    }
    return { ok: true, opId: op.opId, epoch: op.epoch, prfSaltB64: saltRes.value };
  }

  /**
   * A15 Step 2: Finalize device-auth enrollment after OS WebAuthn check returns.
   * Epoch-fenced in AK0: cancelled checks or late results arriving after lock/switch NEVER enroll!
   */
  async completeDeviceAuthEnroll(opts: {
    readonly opId: number;
    readonly epoch: number;
    readonly ok: boolean;
    readonly credentialIdB64?: Base64Bytes;
    readonly prfSaltB64?: Base64Bytes;
    readonly prfOutputB64?: Base64Bytes;
    readonly environmentId?: string;
  }): Promise<{ readonly ok: true } | { readonly ok: false; readonly code: string }> {
    const canWrap =
      opts.ok &&
      Boolean(this.vaultKeyB64) &&
      Boolean(opts.credentialIdB64) &&
      Boolean(opts.prfSaltB64) &&
      Boolean(opts.prfOutputB64);

    this.dispatch({
      kind: "DeviceAuthEnrollCompleted",
      opId: opts.opId,
      epoch: opts.epoch,
      ok: canWrap,
    });

    if (
      !canWrap ||
      this.state.deviceAuthEnrolled !== true ||
      this.state.sessionEpoch !== opts.epoch ||
      !this.vaultKeyB64
    ) {
      return { ok: false, code: "device_auth_enroll_cancelled" };
    }

    const wrapped = this.core.wrapDeviceAuthVaultKey(
      opts.prfOutputB64!,
      this.state.accountId,
      this.state.deviceAuthId,
      this.state.passwordVersion,
      this.vaultKeyB64,
    );
    if (!wrapped.ok) {
      this.dispatch({ kind: "DeviceAuthDisableRequested" });
      await this.whenIdle();
      return { ok: false, code: `device_auth_wrap_${wrapped.error}` };
    }

    const record: StoredDeviceAuthEnrollment = {
      credentialIdB64: opts.credentialIdB64!,
      prfSaltB64: opts.prfSaltB64!,
      wrappedVaultKey: wrapped.value,
      passwordVersion: this.state.passwordVersion,
      deviceAuthId: this.state.deviceAuthId,
      enrolledAt: this.isoNow(),
      environmentId: opts.environmentId ?? "verified-browser",
    };
    this.deviceAuthEnrolled = true;
    await this.enqueueStorage(async () => {
      await this.store.setDeviceAuthEnrollment(record);
    });
    return { ok: true };
  }

  /** A15: Disable device authentication while unlocked (no extra password or OS check required). */
  async disableDeviceAuth(): Promise<{ readonly ok: true } | { readonly ok: false; readonly code: string }> {
    const prevLen = this.notifications.length;
    this.dispatch({ kind: "DeviceAuthDisableRequested" });
    await this.whenIdle();
    if (this.state.deviceAuthEnrolled === true) {
      return { ok: false, code: this.notifications[prevLen] ?? "vault_locked" };
    }
    return { ok: true };
  }

  /** Return public WebAuthn credentialId + PRF salt ONLY if AK0 permits the requested device-auth action. */
  async getDeviceAuthChallenge(
    action: DeviceAuthAction,
    environmentVerified: boolean,
  ): Promise<
    | { readonly ok: true; readonly credentialIdB64: Base64Bytes; readonly prfSaltB64: Base64Bytes }
    | { readonly ok: false; readonly code: string }
  > {
    const rec = await this.hydrateDeviceAuthState();
    const gate = this.canUseDeviceAuthForAction(action, environmentVerified);
    if (!gate.ok) return gate;
    if (!rec) return { ok: false, code: "device_auth_not_enrolled" };
    return { ok: true, credentialIdB64: rec.credentialIdB64, prfSaltB64: rec.prfSaltB64 };
  }

  /**
   * A14/A15: Unlock locally offline using OS-gated WebAuthn PRF output.
   * Strictly blocked by AK0 in PasswordChangeUnknown (A43), DisabledLocked (B8),
   * RequiresOnlineSignIn (A42), Wiping (A20/A21), unverified env, or stale password_version.
   */
  async unlockWithDeviceAuth(opts: {
    readonly prfOutputB64: Base64Bytes;
    readonly environmentVerified: boolean;
  }): Promise<{ readonly ok: true; readonly state: ClientState } | { readonly ok: false; readonly code: string }> {
    const rec = await this.hydrateDeviceAuthState();
    const gate = this.canUseDeviceAuthForAction("UnlockOffline", opts.environmentVerified);
    if (!gate.ok) return gate;
    if (!rec) return { ok: false, code: "device_auth_not_enrolled" };

    const unwrapped = this.core.unwrapDeviceAuthVaultKey(
      opts.prfOutputB64,
      this.state.accountId,
      this.state.deviceAuthId,
      this.state.passwordVersion,
      rec.wrappedVaultKey,
    );
    if (!unwrapped.ok) {
      return { ok: false, code: "device_auth_unwrap_failed" };
    }
    const nextState = this.unlockWithVaultKey(unwrapped.value);
    if (nextState.mode !== "Unlocked" && nextState.mode !== "RestoreReadOnly") {
      return { ok: false, code: "unlock_blocked_by_mode" };
    }
    await this.hydrateUnlockedCache();
    return { ok: true, state: nextState };
  }

  /**
   * A13/A14: Verify fresh OS device authentication offline for backup export authorization
   * (allowed in Unlocked AND A17 RestoreReadOnly; strictly forbidden for restore/pw-change/revoke/delete).
   */
  async verifyDeviceAuthForExport(opts: {
    readonly prfOutputB64: Base64Bytes;
    readonly environmentVerified: boolean;
  }): Promise<{ readonly ok: true } | { readonly ok: false; readonly code: string }> {
    if (!this.vaultKeyB64) return { ok: false, code: "vault_locked" };
    const rec = await this.hydrateDeviceAuthState();
    const gate = this.canUseDeviceAuthForAction("ExportBackup", opts.environmentVerified);
    if (!gate.ok) return gate;
    if (!rec) return { ok: false, code: "device_auth_not_enrolled" };

    const unwrapped = this.core.unwrapDeviceAuthVaultKey(
      opts.prfOutputB64,
      this.state.accountId,
      this.state.deviceAuthId,
      this.state.passwordVersion,
      rec.wrappedVaultKey,
    );
    if (!unwrapped.ok || unwrapped.value !== this.vaultKeyB64) {
      return { ok: false, code: "device_auth_verify_failed" };
    }
    return { ok: true };
  }

  dispatch(ev: ClientEvent): void {
    this.eventQueue.push(ev);
    if (!this.draining) {
      this.drainQueue();
    }
  }

  async whenIdle(): Promise<void> {
    while (this.draining || this.eventQueue.length > 0 || this.inflightTasks.size > 0) {
      if (this.eventQueue.length > 0 && !this.draining) {
        this.drainQueue();
      }
      if (this.inflightTasks.size > 0) {
        await Promise.all([...this.inflightTasks]);
      } else {
        await this.storageChain;
      }
    }
  }

  private drainQueue(): void {
    this.draining = true;
    try {
      while (this.eventQueue.length > 0) {
        const ev = this.eventQueue.shift()!;
        const currentStatus = ev.kind === "StatusCheckResult" && ev.opId === this.state.activeSyncOpId;
        const out = this.core.clientStep(this.state, ev);
        this.state = out.nextState;
        for (const eff of out.effects) {
          this.handleEffect(eff, ev);
        }
        // Never publish the next locked mode with the previous in-memory key still installed.
        this.onStateChange?.(this.state);
        // A no-change status is final only if the core scheduled no more work.
        if (currentStatus && ev.kind === "StatusCheckResult" && !ev.networkError &&
            ev.snapshot?.status === "Active" && ev.snapshot.activeGeneration === this.state.generation &&
            ev.snapshot.headSeq === this.state.lastSeq && out.effects.length === 0) {
          this.completeSync(ev.epoch);
        }
      }
    } finally {
      this.draining = false;
    }
  }

  private track(promise: Promise<void>): void {
    this.inflightTasks.add(promise);
    // whenIdle observes the original rejection. Do not fork another rejected promise via finally.
    const cleanup = () => this.inflightTasks.delete(promise);
    void promise.then(cleanup, cleanup);
  }

  private enqueueStorage(fn: () => Promise<void>): Promise<void> {
    const next = this.storageChain.then(fn, fn);
    this.storageChain = next.catch(() => undefined);
    this.track(next);
    return next;
  }

  private handleEffect(eff: HostEffect, event: ClientEvent): void {
    const mutation = this.localMutations.get(event);
    const finalPull = event.kind === "PullPageResult" && !event.hasMore;
    const requiredBankId = event.kind === "SaveDraftRequested" && event.draft.entry.entryType === "PaymentCard"
      ? event.draft.entry.card?.bankId : null;
    switch (eff.kind) {
      case "ClearVaultMemory":
        this.clearInMemorySecrets();
        return;

      case "CancelOp": {
        const cancel = this.activeOps.get(eff.opId);
        if (cancel) {
          this.activeOps.delete(eff.opId);
          cancel();
        }
        return;
      }

      case "ResetDeviceAuthEnrollment":
        this.deviceAuthEnrolled = false;
        this.pendingDeviceAuthEnrollOp = null;
        this.enqueueStorage(async () => {
          await this.store.setDeviceAuthEnrollment(null);
        });
        return;

      case "RunCardOcr": {
        const input = this.queuedOcrInput;
        this.queuedOcrInput = null;
        if (!input) {
          this.dispatch({ kind: "CardOcrCancelled" });
          return;
        }
        const ac = new AbortController();
        this.activeOps.set(eff.opId, () => {
          ac.abort();
          this.ocrEngine.terminate();
          input.image.rgba.fill(0);
        });
        this.track(
          (async () => {
            try {
              const res = await this.ocrEngine.recognize(input.image, {
                sideHint: input.sideHint,
                signal: ac.signal,
              });
              this.activeOps.delete(eff.opId);
              if (ac.signal.aborted) return;
              this.pendingRawOcrByOp.set(eff.opId, res);
              this.dispatch({
                kind: "CardOcrCompleted",
                opId: eff.opId,
                epoch: eff.epoch,
              });
            } catch {
              this.activeOps.delete(eff.opId);
              this.pendingRawOcrByOp.delete(eff.opId);
            } finally {
              input.image.rgba.fill(0);
            }
          })(),
        );
        return;
      }

      case "AcceptCardOcrResult": {
        const res = this.pendingRawOcrByOp.get(eff.opId);
        this.pendingRawOcrByOp.delete(eff.opId);
        if (!res || !this.vaultKeyB64) {
          this.discardTransientOcrState();
          this.onOcrSuggestion?.(null);
          return;
        }
        const parsed = this.core.parseCardOcrSuggestions(res.raw, [...this.decryptedBanks.values()]);
        const merged = this.pendingCardOcrSuggestion
          ? this.core.mergeCardOcrSuggestions(this.pendingCardOcrSuggestion, parsed)
          : parsed;
        this.pendingCardOcrSuggestion = merged;
        this.lastOcrMetrics = {
          inferenceMs: res.inferenceMs,
          peakWorkingBytes: res.peakWorkingBytes,
          engineName: res.engineName,
        };
        this.onOcrSuggestion?.(merged, this.lastOcrMetrics);
        return;
      }

      case "DiscardCardOcrResult":
        this.discardTransientOcrState();
        this.onOcrSuggestion?.(null);
        return;

      case "RunDeviceAuthEnroll": {
        this.pendingDeviceAuthEnrollOp = { opId: eff.opId, epoch: eff.epoch };
        this.activeOps.set(eff.opId, () => {
          if (this.pendingDeviceAuthEnrollOp?.opId === eff.opId) {
            this.pendingDeviceAuthEnrollOp = null;
          }
        });
        this.onDeviceAuthEnrollRequested?.(eff.opId, eff.epoch);
        return;
      }

      case "NotifyUser":
        this.notifications.push(eff.code);
        this.onNotify?.(eff.code);
        return;

      case "CommitLocalSave":
        this.enqueueStorage(async () => {
          let counts: { outboxCount: number; outboxMaxSeq: number };
          try {
            if (mutation) {
              mutation.guard.checkCurrent?.();
              const res = await this.store.commitGuardedLocalSave(eff.syncOp, mutation.guard);
              if (!res.ok) throw new MutationRefused("entry_changed");
              counts = res;
              mutation.result = { ok: true };
            } else {
              counts = await this.store.commitLocalSave(eff.syncOp);
            }
          } catch (error) {
            if (mutation) mutation.result = { ok: false, code: error instanceof MutationRefused ? error.message : "local_storage_error" };
            if (error instanceof MutationRefused) return;
            this.dispatch({
              kind: "IdbCommitFinished",
              opId: eff.opId,
              epoch: eff.epoch,
              ok: false,
              outboxCount: this.state.outboxCount,
              outboxMaxSeq: this.state.outboxMaxSeq,
            });
            return;
          }
          if (this.vaultKeyB64) await this.hydrateUnlockedCache().catch(() => undefined);
          this.dispatch({
            kind: "IdbCommitFinished", opId: eff.opId, epoch: eff.epoch, ok: true,
            outboxCount: counts.outboxCount, outboxMaxSeq: counts.outboxMaxSeq,
          });
        });
        return;

      case "CommitGuardedLocalSave":
        this.enqueueStorage(async () => {
          try {
            const res = await this.store.commitGuardedLocalSave(eff.syncOp, {
              requiredBankId,
              deleteDraftId: eff.deleteDraftId,
              expectedServerVersion: eff.expectedServerVersion ?? null,
              requireNotDeleted: eff.requireNotDeleted,
              requireDraftExists: eff.requireDraftExists,
            });
            if (!res.ok) {
              this.settleGuardedSave(eff.deleteDraftId, {
                kind: "Conflict",
                conflict: res.conflict,
                currentServerVersion: res.currentServerVersion,
              });
              const code = `draft_save_conflict_${res.conflict.toLowerCase()}`;
              this.notifications.push(code);
              this.onNotify?.(code);
              this.dispatch({
                kind: "IdbCommitFinished",
                opId: eff.opId,
                epoch: eff.epoch,
                ok: false,
                outboxCount: this.state.outboxCount,
                outboxMaxSeq: this.state.outboxMaxSeq,
              });
              return;
            }
            this.settleGuardedSave(eff.deleteDraftId, { kind: "Committed", entryId: eff.syncOp.entryId });
            if (this.vaultKeyB64) await this.hydrateUnlockedCache().catch(() => undefined);
            this.dispatch({
              kind: "IdbCommitFinished",
              opId: eff.opId,
              epoch: eff.epoch,
              ok: true,
              outboxCount: res.outboxCount,
              outboxMaxSeq: res.outboxMaxSeq,
            });
          } catch (error) {
            if (error instanceof MutationRefused) {
              this.settleGuardedSave(eff.deleteDraftId, { kind: "Failed", code: error.message });
              return;
            }
            this.settleGuardedSave(eff.deleteDraftId, { kind: "Failed" });
            this.dispatch({
              kind: "IdbCommitFinished",
              opId: eff.opId,
              epoch: eff.epoch,
              ok: false,
              outboxCount: this.state.outboxCount,
              outboxMaxSeq: this.state.outboxMaxSeq,
            });
          }
        });
        return;

      case "CommitPushResults":
        this.enqueueStorage(async () => {
          await this.store.commitPushResults(eff.ackedOpIds, eff.maxAppliedSeq);
        });
        return;

      case "CommitPullPage":
        this.enqueueStorage(async () => {
          try {
            await this.store.commitPullPage(eff.rows, eff.nextSeq);
            if (this.vaultKeyB64) await this.hydrateUnlockedCache();
            if (finalPull) this.completeSync(eff.epoch);
          } catch {
            // A7: Atomic pull page failed (e.g., storage full / crash) — cancel chained pull and roll back cursor
            this.consecutiveSyncErrors += 1;
            this.lastErrorCode = "PULL_COMMIT_FAILED";
            if (this.state.activeSyncOpId !== null && this.state.activeSyncOpId !== undefined) {
              const cancel = this.activeOps.get(this.state.activeSyncOpId);
              if (cancel) {
                this.activeOps.delete(this.state.activeSyncOpId);
                cancel();
              }
            }
            const persisted = await this.store.getMeta().catch(() => null);
            this.state = {
              ...this.state,
              lastSeq: persisted ? persisted.lastSeq : this.state.lastSeq,
              activeSyncOpId: null,
            };
            this.notifications.push("local_storage_error");
            this.onNotify?.("local_storage_error");
            this.onStateChange?.(this.state);
          }
        });
        return;

      case "WipePriorGeneration":
        this.enqueueStorage(async () => {
          await this.store.wipePriorGeneration(eff.newGeneration);
          if (this.vaultKeyB64) await this.hydrateUnlockedCache();
        });
        return;

      case "WipeAccountLocal":
        this.clearInMemorySecrets();
        this.pendingSignature = null;
        this.deviceAuthEnrolled = false;
        this.pendingWipeIncomplete = true;
        this.enqueueStorage(async () => {
          try {
            await this.store.wipeAccount();
            this.pendingWipeIncomplete = false;
          } catch {
            // A20/A21: Keep Wiping mode (unlock permanently blocked) until cleanup retry succeeds!
            this.lastErrorCode = "WIPE_INTERRUPTED";
            await this.store.persistPendingOp(null, "Wiping").catch(() => undefined);
          }
        });
        return;

      case "PersistPendingOp": {
        const profile = (event.kind === "PasswordChangeReply" ||
          (event.kind === "ResolvePendingOpReply" && event.newPasswordVersion != null)) && event.outcome === "Committed"
          ? this.getUnlockProfile() : undefined;
        this.enqueueStorage(async () => {
          const signed: SignedPendingOp | null =
            eff.ticket && this.pendingSignature
              ? { ticket: eff.ticket, signature: this.pendingSignature }
              : null;
          if (!eff.ticket) this.pendingSignature = null;
          const mode = eff.ticket?.opKind === "PasswordChange" && eff.mode === "Unlocked"
            ? "PasswordChangeUnknown" : eff.mode;
          await this.store.persistPendingOp(signed, mode, profile);
        });
        return;
      }

      case "FetchStatus": {
        const ac = new AbortController();
        const reqDeviceAuthId = this.state.deviceAuthId;
        this.activeOps.set(eff.opId, () => ac.abort());
        this.track(
          (async () => {
            try {
              if (!this.online) throw new Error("offline");
              const res = await this.apiJson<protocol_StatusSnapshot & { isAdmin?: boolean }>(
                "GET",
                "/api/status",
                undefined,
                ac.signal,
              );
              this.activeOps.delete(eff.opId);
              if (!res.ok || !res.data) {
                this.consecutiveSyncErrors += 1;
                this.lastErrorCode = `STATUS_${res.status}`;
                this.dispatch({
                  kind: "StatusCheckResult",
                  opId: eff.opId,
                  epoch: eff.epoch,
                  snapshot: null,
                  networkError: true,
                  deviceAuthId: reqDeviceAuthId,
                });
                return;
              }
              const { isAdmin, ...snapshot } = res.data;
              if (this.state.sessionEpoch === eff.epoch && this.state.activeSyncOpId === eff.opId &&
                  this.state.deviceAuthId === reqDeviceAuthId && snapshot.status === "Active" && typeof isAdmin === "boolean") {
                this.adminRole = isAdmin;
              }
              this.dispatch({
                kind: "StatusCheckResult",
                opId: eff.opId,
                epoch: eff.epoch,
                snapshot,
                networkError: false,
                deviceAuthId: reqDeviceAuthId,
              });
            } catch {
              this.activeOps.delete(eff.opId);
              this.consecutiveSyncErrors += 1;
              this.lastErrorCode = "STATUS_NETWORK_ERROR";
              this.dispatch({
                kind: "StatusCheckResult",
                opId: eff.opId,
                epoch: eff.epoch,
                snapshot: null,
                networkError: true,
                deviceAuthId: reqDeviceAuthId,
              });
            }
          })(),
        );
        return;
      }

      case "PushOutbox": {
        const ac = new AbortController();
        this.activeOps.set(eff.opId, () => ac.abort());
        this.track(
          (async () => {
            try {
              await this.storageChain;
              if (!this.online || ac.signal.aborted) throw new Error("offline_or_aborted");
              const batch = await this.store.readOutbox(eff.maxBatch);
              if (batch.length === 0) {
                this.activeOps.delete(eff.opId);
                this.dispatch({
                  kind: "PushBatchResult",
                  opId: eff.opId,
                  epoch: eff.epoch,
                  results: [],
                  generationMismatch: null,
                  networkError: false,
                });
                return;
              }
              const res = await this.apiJson<{
                results: protocol_PushOpResult[];
                generationMismatch: number | null;
              }>(
                "POST",
                "/api/sync/push",
                { ops: batch.map((b) => b.syncOp) },
                ac.signal,
              );
              this.activeOps.delete(eff.opId);
              if (!res.ok || !res.data) {
                this.consecutiveSyncErrors += 1;
                this.lastErrorCode = `PUSH_${res.status}`;
                this.dispatch({
                  kind: "PushBatchResult",
                  opId: eff.opId,
                  epoch: eff.epoch,
                  results: [],
                  generationMismatch: null,
                  networkError: true,
                });
                return;
              }
              this.dispatch({
                kind: "PushBatchResult",
                opId: eff.opId,
                epoch: eff.epoch,
                results: res.data.results,
                generationMismatch: res.data.generationMismatch,
                networkError: false,
              });
            } catch {
              this.activeOps.delete(eff.opId);
              if (!ac.signal.aborted && this.state.sessionEpoch === eff.epoch) {
                this.consecutiveSyncErrors += 1;
                this.lastErrorCode = "PUSH_NETWORK_ERROR";
              }
              this.dispatch({
                kind: "PushBatchResult",
                opId: eff.opId,
                epoch: eff.epoch,
                results: [],
                generationMismatch: null,
                networkError: true,
              });
            }
          })(),
        );
        return;
      }

      case "PullChanges": {
        const ac = new AbortController();
        this.activeOps.set(eff.opId, () => ac.abort());
        this.track(
          (async () => {
            try {
              await this.storageChain;
              if (!this.online || ac.signal.aborted) throw new Error("offline_or_aborted");
              const res = await this.apiJson<{
                generationMismatch: number | null;
                rows: protocol_PullEntryRow[];
                nextSeq: number;
                hasMore: boolean;
              }>(
                "GET",
                `/api/sync/changes?generation=${eff.generation}&afterSeq=${eff.afterSeq}&limit=${eff.limit}`,
                undefined,
                ac.signal,
              );
              this.activeOps.delete(eff.opId);
              if (!res.ok || !res.data) {
                this.consecutiveSyncErrors += 1;
                this.lastErrorCode = `PULL_${res.status}`;
                this.dispatch({
                  kind: "PullPageResult",
                  opId: eff.opId,
                  epoch: eff.epoch,
                  rows: [],
                  nextSeq: eff.afterSeq,
                  hasMore: false,
                  generationMismatch: null,
                  networkError: true,
                });
                return;
              }
              this.dispatch({
                kind: "PullPageResult",
                opId: eff.opId,
                epoch: eff.epoch,
                rows: res.data.rows,
                nextSeq: res.data.nextSeq,
                hasMore: res.data.hasMore,
                generationMismatch: res.data.generationMismatch,
                networkError: false,
              });
            } catch {
              this.activeOps.delete(eff.opId);
              if (!ac.signal.aborted && this.state.sessionEpoch === eff.epoch) {
                this.consecutiveSyncErrors += 1;
                this.lastErrorCode = "PULL_NETWORK_ERROR";
              }
              this.dispatch({
                kind: "PullPageResult",
                opId: eff.opId,
                epoch: eff.epoch,
                rows: [],
                nextSeq: eff.afterSeq,
                hasMore: false,
                generationMismatch: null,
                networkError: true,
              });
            }
          })(),
        );
        return;
      }

      case "ResolvePendingOp": {
        const ac = new AbortController();
        const ownsResolution = () => eff.ticket.opKind !== "PasswordChange" ||
          (!ac.signal.aborted && this.state.pendingOp?.opId === eff.ticket.opId &&
            this.state.activeSyncOpId === eff.opId && this.state.sessionEpoch === eff.epoch);
        this.activeOps.set(eff.opId, () => ac.abort());
        this.track(
          (async () => {
            try {
              await this.storageChain;
              const meta = await this.store.getMeta();
              if (!ownsResolution()) return;
              const sig = this.pendingSignature ?? meta.pendingOp?.signature;
              if (!this.online || !sig) throw new Error("cannot_resolve_offline");
              const res = await this.apiJson<{
                outcome: protocol_OpOutcomeKind;
                newGeneration?: number | null;
                newPasswordVersion?: number | null;
                kdfSalt?: Base64Bytes;
                kdfMemoryKib?: number;
                kdfIterations?: number;
                kdfParallelism?: number;
                wrappedVaultKey?: protocol_EncryptedEnvelope;
              }>(
                "POST",
                "/api/ops/resolve",
                { ticket: eff.ticket, signature: sig },
                ac.signal,
              );
              if (!ownsResolution()) return;
              if (!res.ok || !res.data || !["Committed", "DefinitivelyNotCommitted", "Superseded", "StillUnknown"].includes(res.data.outcome)) {
                throw new Error("unresolved_operation");
              }
              if (eff.ticket.opKind === "PasswordChange" && res.data.outcome === "Committed") {
                const { kdfSalt, kdfMemoryKib, kdfIterations, kdfParallelism, wrappedVaultKey, newPasswordVersion } = res.data;
                if (!kdfSalt || !kdfMemoryKib || !kdfIterations || !kdfParallelism || !wrappedVaultKey?.ciphertext ||
                    !wrappedVaultKey.nonce || newPasswordVersion !== eff.ticket.basePasswordVersion + 1) {
                  throw new Error("incomplete_password_resolution");
                }
                this.localKdfSaltB64 = kdfSalt;
                this.localKdfParams = { memoryKib: kdfMemoryKib, iterations: kdfIterations, parallelism: kdfParallelism };
                this.localWrappedVaultKey = { nonce: wrappedVaultKey.nonce, ciphertext: wrappedVaultKey.ciphertext };
              }
              this.dispatch({
                kind: "ResolvePendingOpReply",
                opId: eff.opId,
                epoch: eff.epoch,
                outcome: res.data.outcome,
                newGeneration: res.data.newGeneration ?? null,
                newPasswordVersion: res.data.newPasswordVersion ?? null,
              });
            } catch {
              if (!ownsResolution()) return;
              this.dispatch({
                kind: "ResolvePendingOpReply",
                opId: eff.opId,
                epoch: eff.epoch,
                outcome: "StillUnknown",
                newGeneration: null,
                newPasswordVersion: null,
              });
            } finally {
              this.activeOps.delete(eff.opId);
            }
          })(),
        );
        return;
      }

      case "SyncBackupCoverage": {
        const ac = new AbortController();
        this.activeOps.set(eff.opId, () => ac.abort());
        this.track(
          (async () => {
            try {
              if (!this.online) return;
              await this.apiJson(
                "POST",
                "/api/backup/coverage",
                {
                  generation: eff.generation,
                  coveredServerSeq: eff.coveredServerSeq,
                  confirmedAt: eff.confirmedAt,
                  backupCreatedAt: this.backupMeta.lastConfirmedBackupCreatedAt ?? eff.confirmedAt,
                },
                ac.signal,
              );
            } catch {
              // best-effort; retried on next confirmation or sync
            } finally {
              this.activeOps.delete(eff.opId);
            }
          })(),
        );
        return;
      }
    }
  }

  // This hint is for rendering only. The server independently checks current authority.
  adminRole: boolean | undefined;
  private accessBusy = false;

  async requestAccess(request: AccessRequest, epoch: number, isOwner: () => boolean,
    source: BufferSource, params: KdfParams | null): Promise<AccessResult> {
    const { accountId, deviceAuthId, passwordVersion } = this.state;
    const isCurrent = () => isOwner() && this.online && this.isUnlockedInMemory() &&
      this.state.mode === "Unlocked" && this.state.sessionEpoch === epoch && !this.state.pendingOp &&
      this.state.accountId === accountId && this.state.deviceAuthId === deviceAuthId &&
      this.state.passwordVersion === passwordVersion;
    if (!this.online) return { ok: false, code: "offline" };
    if (this.accessBusy || !isCurrent()) return { ok: false, code: "blocked" };
    this.accessBusy = true;
    let submitted = false;
    try {
      const result = await executeAccess(request, {
        accountId, deviceAuthId, isAdmin: this.adminRole === true, isCurrent,
        verify: async password => {
          if (!params || !this.localKdfSaltB64 || !password || !isCurrent()) return null;
          const kdf = await deriveArgon2idDisposable(source, password, base64ToBytes(this.localKdfSaltB64), params);
          try {
            if (!isCurrent()) return null;
            const verifier = this.core.deriveAccountAuthVerifier(bytesToBase64(kdf.key), accountId);
            return verifier.ok ? verifier.value : null;
          } finally { kdf.key.fill(0); }
        },
        api: async (method, path, body) => {
          if (!isCurrent()) throw new Error("blocked");
          submitted = method === "POST";
          return this.apiJson(method, path, body, AbortSignal.timeout(20_000));
        },
      });
      if (!isCurrent()) return { ok: false, code: "blocked", uncertain: submitted };
      if (!result.ok && (result.code === "admin_required" || result.code === "session_expired")) {
        if (result.code === "admin_required") this.adminRole = false;
        this.triggerSync();
      }
      return result;
    } catch {
      return { ok: false, code: submitted ? "unknown" : "unavailable", uncertain: submitted };
    } finally { this.accessBusy = false; }
  }

  private async apiJson<T = unknown>(
    method: "GET" | "POST",
    pathname: string,
    body?: unknown,
    signal?: AbortSignal,
  ): Promise<{ readonly ok: boolean; readonly status: number; readonly data: T }> {
    const resp = await this.fetchFn(`${this.apiBaseUrl}${pathname}`, {
      method,
      headers: {
        authorization: `Bearer ${this.bearerToken}`,
        ...(body !== undefined ? { "content-type": "application/json" } : {}),
      },
      body: body !== undefined ? JSON.stringify(body) : undefined,
      signal,
    });
    const data = (await resp.json().catch(() => ({}))) as T;
    return { ok: resp.ok, status: resp.status, data };
  }

  private isoNow(): string {
    return this.now().toISOString().replace(/\.\d{3}Z$/, "Z");
  }
}
