import {
  base64ToBytes,
  bytesToBase64,
  type Base64Bytes,
  type ClientCore,
  type ClientEvent,
  type ClientState,
  type crypto_format_GeneratedPassword,
  type crypto_format_PasswordGenOptions,
  type HostEffect,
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
  DEFAULT_LOCK_POLICY,
  type AccountStore,
  type SignedPendingOp,
  type StoredDraftRecord,
} from "../adapters/idb.ts";
import { deriveArgon2idDisposable, type KdfParams } from "../adapters/kdf.ts";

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
  readonly onNotify?: (code: string) => void;
  readonly onStateChange?: (state: ClientState) => void;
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

export class VaultRuntime {
  private readonly core: ClientCore;
  private readonly store: AccountStore;
  private readonly apiBaseUrl: string;
  private bearerToken: string;
  private readonly fetchFn: FetchLike;
  private readonly now: () => Date;
  private readonly onNotify?: (code: string) => void;
  private readonly onStateChange?: (state: ClientState) => void;

  private state: ClientState;
  private vaultKeyB64: Base64Bytes | null = null;
  private pendingSignature: string | null = null;
  private deviceAuthEnrolled = false;
  public localKdfSaltB64: Base64Bytes | null = null;
  public localWrappedVaultKey: protocol_EncryptedEnvelope | null = null;
  public readonly notifications: string[] = [];

  private readonly eventQueue: ClientEvent[] = [];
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
  private lastGuardedSaveConflict: {
    readonly conflict: "Outdated" | "Deleted" | "DraftAlreadyConsumed";
    readonly currentServerVersion: number;
  } | null = null;
  private lastCommittedEntryId: string | null = null;

  constructor(config: VaultRuntimeConfig) {
    this.core = config.core;
    this.store = config.store;
    this.apiBaseUrl = config.apiBaseUrl.replace(/\/+$/, "");
    this.bearerToken = config.bearerToken;
    this.fetchFn = config.fetchFn ?? globalThis.fetch.bind(globalThis);
    this.now = config.now ?? (() => new Date());
    this.onNotify = config.onNotify;
    this.onStateChange = config.onStateChange;
    this.state = config.initialState;
    this.pendingSignature = config.initialPendingSignature ?? null;
    this.lastUserActivityMs = this.now().getTime();
  }

  private consumeGuardedSaveConflict(): {
    readonly conflict: "Outdated" | "Deleted" | "DraftAlreadyConsumed";
    readonly currentServerVersion: number;
  } | null {
    const c = this.lastGuardedSaveConflict;
    this.lastGuardedSaveConflict = null;
    return c;
  }

  private clearInMemorySecrets(): void {
    this.vaultKeyB64 = null;
    this.decryptedEntries.clear();
    this.decryptedBanks.clear();
    this.decryptedDrafts.clear();
    this.recentEntryIds.length = 0;
    this.lastGeneratedPasswordPreview = null;
    this.hiddenSinceMs = null;
    this.privacyHidden = false;
  }

  getState(): ClientState {
    return this.state;
  }

  isUnlockedInMemory(): boolean {
    return this.vaultKeyB64 !== null;
  }

  isDeviceAuthEnrolled(): boolean {
    return this.deviceAuthEnrolled;
  }

  setDeviceAuthEnrolled(v: boolean): void {
    this.deviceAuthEnrolled = v;
  }

  setOnline(online: boolean): void {
    this.online = online;
  }

  isBackupCovered(): boolean {
    return this.core.clientIsBackupCovered(this.state);
  }

  /** Supply decrypted vault key (from disposable KDF unwrap) and transition Locked -> Unlocked. */
  unlockWithVaultKey(vaultKeyB64: Base64Bytes): ClientState {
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

  triggerSync(): void {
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
    | { readonly ok: true; readonly ticket: protocol_OpTicket; readonly signature: string; readonly outcome: protocol_OpOutcomeKind }
    | { readonly ok: false; readonly code: string }
  > {
    if (!this.vaultKeyB64) return { ok: false, code: "vault_locked" };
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
    );
    if (!ticketResp.ok) return { ok: false, code: `ticket_failed_${ticketResp.status}` };
    const { ticket, signature } = ticketResp.data;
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
    await this.whenIdle();

    const opId = this.state.nextOpSeq;
    const epoch = this.state.sessionEpoch;

    if (opts.faults?.dropBeforeSubmit) {
      this.dispatch({
        kind: "PasswordChangeReply",
        opId,
        epoch,
        outcome: "StillUnknown",
        newPasswordVersion: null,
      });
      await this.whenIdle();
      return { ok: true, ticket, signature, outcome: "StillUnknown" };
    }

    const resp = await this.apiJson<{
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
    });

    if (opts.faults?.dropReplyAfterCommit) {
      this.dispatch({
        kind: "PasswordChangeReply",
        opId,
        epoch,
        outcome: "StillUnknown",
        newPasswordVersion: null,
      });
      await this.whenIdle();
      return { ok: true, ticket, signature, outcome: "StillUnknown" };
    }

    const outcome: protocol_OpOutcomeKind = resp.data?.outcome ?? "StillUnknown";
    if (outcome === "Committed") {
      this.localKdfSaltB64 = newSaltRes.value;
      this.localWrappedVaultKey = newWrapped.value;
    }
    this.dispatch({
      kind: "PasswordChangeReply",
      opId,
      epoch,
      outcome,
      newPasswordVersion: resp.data?.newPasswordVersion ?? null,
    });
    await this.whenIdle();
    return { ok: true, ticket, signature, outcome };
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

  /** Decrypt live entries, banks, and local drafts into in-memory caches while unlocked. */
  async hydrateUnlockedCache(): Promise<void> {
    if (!this.vaultKeyB64) {
      this.clearInMemorySecrets();
      return;
    }
    this.lockPolicy = await this.store.getLockPolicy();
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

  /** A16: Create, rename, archive, or restore a personal bank (ordinary A5 edit; never permanently deleted). */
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
    this.saveEntry(bankId, "UpsertBank", encoded.value, opts.nowUtc);
    await this.whenIdle();
    await this.hydrateUnlockedCache();
    return { ok: true, bankId };
  }

  /** A7/A25/A26: Encrypt and persist a local-only draft (never synced, never exported). */
  async saveLocalDraft(
    draft: vault_domain_DraftPayload,
  ): Promise<{ readonly ok: true } | { readonly ok: false; readonly code: string }> {
    if (!this.vaultKeyB64) return { ok: false, code: "vault_locked" };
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
    await this.enqueueStorage(async () => {
      await this.store.saveDraft(rec);
    });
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

    this.lastGuardedSaveConflict = null;
    this.lastCommittedEntryId = null;
    const fallbackEntryId =
      decision.kind === "CommitOverwrite" ? decision.entryId : decision.newEntryId;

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

    const txConflict = this.consumeGuardedSaveConflict();
    if (txConflict) {
      return {
        ok: false,
        txConflict: txConflict.conflict,
        currentServerVersion: txConflict.currentServerVersion,
      };
    }

    await this.hydrateUnlockedCache();
    return { ok: true, entryId: this.lastCommittedEntryId ?? fallbackEntryId };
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
    this.lockPolicy = validated.value;
    await this.enqueueStorage(async () => {
      await this.store.setLockPolicy(validated.value);
    });
    return { ok: true };
  }

  isPrivacyHidden(): boolean {
    return this.privacyHidden;
  }

  /** Record genuine user interaction (NEVER called by sync polling — A24). */
  recordUserActivity(nowMs?: number): void {
    if (!this.vaultKeyB64) return;
    this.lastUserActivityMs = nowMs ?? this.now().getTime();
  }

  /** B12/R7: Immediately hide secrets and discard transient generator previews on app switch. */
  onVisibilityHidden(nowMs?: number): vault_domain_LockTimerAction {
    const t = nowMs ?? this.now().getTime();
    this.lastGeneratedPasswordPreview = null;
    if (!this.vaultKeyB64) {
      this.privacyHidden = false;
      this.hiddenSinceMs = null;
      return "StayUnlocked";
    }
    this.privacyHidden = true;
    this.hiddenSinceMs = t;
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
        const out = this.core.clientStep(this.state, ev);
        this.state = out.nextState;
        this.onStateChange?.(this.state);
        for (const eff of out.effects) {
          this.handleEffect(eff);
        }
      }
    } finally {
      this.draining = false;
    }
  }

  private track(promise: Promise<void>): void {
    this.inflightTasks.add(promise);
    promise.finally(() => {
      this.inflightTasks.delete(promise);
    });
  }

  private enqueueStorage(fn: () => Promise<void>): Promise<void> {
    const next = this.storageChain.then(fn, fn);
    this.storageChain = next.catch(() => undefined);
    this.track(next);
    return next;
  }

  private handleEffect(eff: HostEffect): void {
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
        return;

      case "NotifyUser":
        this.notifications.push(eff.code);
        this.onNotify?.(eff.code);
        return;

      case "CommitLocalSave":
        this.enqueueStorage(async () => {
          try {
            const res = await this.store.commitLocalSave(eff.syncOp);
            this.lastCommittedEntryId = eff.syncOp.entryId;
            if (this.vaultKeyB64) await this.hydrateUnlockedCache();
            this.dispatch({
              kind: "IdbCommitFinished",
              opId: eff.opId,
              epoch: eff.epoch,
              ok: true,
              outboxCount: res.outboxCount,
              outboxMaxSeq: res.outboxMaxSeq,
            });
          } catch {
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

      case "CommitGuardedLocalSave":
        this.enqueueStorage(async () => {
          try {
            const res = await this.store.commitGuardedLocalSave(eff.syncOp, {
              deleteDraftId: eff.deleteDraftId,
              expectedServerVersion: eff.expectedServerVersion ?? null,
              requireNotDeleted: eff.requireNotDeleted,
              requireDraftExists: eff.requireDraftExists,
            });
            if (!res.ok) {
              this.lastGuardedSaveConflict = {
                conflict: res.conflict,
                currentServerVersion: res.currentServerVersion,
              };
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
            this.lastCommittedEntryId = eff.syncOp.entryId;
            if (this.vaultKeyB64) await this.hydrateUnlockedCache();
            this.dispatch({
              kind: "IdbCommitFinished",
              opId: eff.opId,
              epoch: eff.epoch,
              ok: true,
              outboxCount: res.outboxCount,
              outboxMaxSeq: res.outboxMaxSeq,
            });
          } catch {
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
          await this.store.commitPullPage(eff.rows, eff.nextSeq);
          if (this.vaultKeyB64) await this.hydrateUnlockedCache();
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
        this.enqueueStorage(async () => {
          await this.store.wipeAccount();
        });
        return;

      case "PersistPendingOp":
        this.enqueueStorage(async () => {
          const signed: SignedPendingOp | null =
            eff.ticket && this.pendingSignature
              ? { ticket: eff.ticket, signature: this.pendingSignature }
              : null;
          if (!eff.ticket) this.pendingSignature = null;
          await this.store.persistPendingOp(signed, eff.mode);
        });
        return;

      case "FetchStatus": {
        const ac = new AbortController();
        this.activeOps.set(eff.opId, () => ac.abort());
        this.track(
          (async () => {
            try {
              if (!this.online) throw new Error("offline");
              const res = await this.apiJson<protocol_StatusSnapshot>(
                "GET",
                "/api/status",
                undefined,
                ac.signal,
              );
              this.activeOps.delete(eff.opId);
              if (!res.ok || !res.data) {
                this.consecutiveSyncErrors += 1;
                this.dispatch({
                  kind: "StatusCheckResult",
                  opId: eff.opId,
                  epoch: eff.epoch,
                  snapshot: null,
                  networkError: true,
                });
                return;
              }
              this.consecutiveSyncErrors = 0;
              this.dispatch({
                kind: "StatusCheckResult",
                opId: eff.opId,
                epoch: eff.epoch,
                snapshot: res.data,
                networkError: false,
              });
            } catch {
              this.activeOps.delete(eff.opId);
              this.consecutiveSyncErrors += 1;
              this.dispatch({
                kind: "StatusCheckResult",
                opId: eff.opId,
                epoch: eff.epoch,
                snapshot: null,
                networkError: true,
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
        this.activeOps.set(eff.opId, () => ac.abort());
        this.track(
          (async () => {
            try {
              await this.storageChain;
              const meta = await this.store.getMeta();
              const sig = this.pendingSignature ?? meta.pendingOp?.signature;
              if (!this.online || !sig) throw new Error("cannot_resolve_offline");
              const res = await this.apiJson<{
                outcome: protocol_OpOutcomeKind;
                newGeneration?: number | null;
                newPasswordVersion?: number | null;
                kdfSalt?: Base64Bytes;
                wrappedVaultKey?: protocol_EncryptedEnvelope;
              }>(
                "POST",
                "/api/ops/resolve",
                { ticket: eff.ticket, signature: sig },
                ac.signal,
              );
              this.activeOps.delete(eff.opId);
              if (!res.ok || !res.data) {
                this.dispatch({
                  kind: "ResolvePendingOpReply",
                  opId: eff.opId,
                  epoch: eff.epoch,
                  outcome: "StillUnknown",
                  newGeneration: null,
                  newPasswordVersion: null,
                });
                return;
              }
              if (res.data.kdfSalt) this.localKdfSaltB64 = res.data.kdfSalt;
              if (res.data.wrappedVaultKey) this.localWrappedVaultKey = res.data.wrappedVaultKey;
              this.dispatch({
                kind: "ResolvePendingOpReply",
                opId: eff.opId,
                epoch: eff.epoch,
                outcome: res.data.outcome,
                newGeneration: res.data.newGeneration ?? null,
                newPasswordVersion: res.data.newPasswordVersion ?? null,
              });
            } catch {
              this.activeOps.delete(eff.opId);
              this.dispatch({
                kind: "ResolvePendingOpReply",
                opId: eff.opId,
                epoch: eff.epoch,
                outcome: "StillUnknown",
                newGeneration: null,
                newPasswordVersion: null,
              });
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
