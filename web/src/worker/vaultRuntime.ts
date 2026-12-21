import {
  base64ToBytes,
  bytesToBase64,
  type Base64Bytes,
  type ClientCore,
  type ClientEvent,
  type ClientState,
  type HostEffect,
  type protocol_EncryptedEnvelope,
  type protocol_OpKind,
  type protocol_OpOutcomeKind,
  type protocol_OpTicket,
  type protocol_PullEntryRow,
  type protocol_PushOpResult,
  type protocol_StatusSnapshot,
} from "../../../generated/ak0/ClientCore/ClientCore.ts";
import type { AccountStore, SignedPendingOp } from "../adapters/idb.ts";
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
      this.vaultKeyB64 = null;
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
        this.vaultKeyB64 = null;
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
        });
        return;

      case "WipePriorGeneration":
        this.enqueueStorage(async () => {
          await this.store.wipePriorGeneration(eff.newGeneration);
        });
        return;

      case "WipeAccountLocal":
        this.vaultKeyB64 = null;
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
                this.dispatch({
                  kind: "StatusCheckResult",
                  opId: eff.opId,
                  epoch: eff.epoch,
                  snapshot: null,
                  networkError: true,
                });
                return;
              }
              this.dispatch({
                kind: "StatusCheckResult",
                opId: eff.opId,
                epoch: eff.epoch,
                snapshot: res.data,
                networkError: false,
              });
            } catch {
              this.activeOps.delete(eff.opId);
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
