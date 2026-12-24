import type {
  ClientMode,
  protocol_BackupWatermark,
  protocol_EncryptedEnvelope,
  protocol_OpTicket,
  protocol_PullEntryRow,
  protocol_SyncPushOp,
  vault_domain_LockTimerPolicy,
} from "../../../generated/ak0/ClientCore/ClientCore.ts";
import type { StoredDeviceAuthEnrollment } from "./deviceAuth.ts";

export interface StoredEntryRecord {
  readonly entryId: string;
  readonly opKind: protocol_PullEntryRow["opKind"];
  readonly isDeleted: boolean;
  readonly changeSeq: number;
  readonly editedAt: string;
  readonly envelope?: protocol_PullEntryRow["envelope"];
}

export interface StoredDraftRecord {
  readonly draftId: string;
  readonly targetEntryId: string | null;
  readonly baseServerVersion: number;
  readonly updatedAt: string;
  readonly envelope: protocol_EncryptedEnvelope;
}

export interface OutboxRecord {
  readonly seq: number;
  readonly opId: string;
  readonly syncOp: protocol_SyncPushOp;
}

export interface SignedPendingOp {
  readonly ticket: protocol_OpTicket;
  readonly signature: string;
  readonly restore?: { readonly sourceBackupCreatedAt: string; readonly expectedCount: number };
}

/** Local unlock metadata only. Never include a verifier, password, token or plaintext key. */
export interface UnlockProfile {
  readonly accountId: string;
  readonly deviceAuthId: string;
  readonly passwordVersion: number;
  readonly kdfSalt: string;
  readonly kdfMemoryKib: number;
  readonly kdfIterations: number;
  readonly kdfParallelism: number;
  readonly wrappedVaultKey: protocol_EncryptedEnvelope;
}

export interface BackupReminderMeta {
  /** Present until the confirmed replacement was fully pulled and decoded, including an empty file. */
  readonly loadingRestoreCount?: number | null;
  readonly pendingCoverage?: {
    readonly generation: number;
    readonly coveredServerSeq: number;
    readonly confirmedAt: string;
    readonly backupCreatedAt: string;
  } | null;
  readonly serverCoveredSeq?: number;
  readonly firstSavedAt: string | null;
  readonly lastConfirmedBackupAt: string | null;
  readonly lastConfirmedBackupCreatedAt: string | null;
  readonly lastRestoreAt: string | null;
  readonly lastRestoreSourceCreatedAt: string | null;
  readonly snoozedUntil: string | null;
  readonly localConfirmedExport: protocol_BackupWatermark | null;
}

export const DEFAULT_BACKUP_META: BackupReminderMeta = {
  firstSavedAt: null,
  lastConfirmedBackupAt: null,
  lastConfirmedBackupCreatedAt: null,
  lastRestoreAt: null,
  lastRestoreSourceCreatedAt: null,
  snoozedUntil: null,
  localConfirmedExport: null,
};

export interface PersistedMeta {
  readonly generation: number;
  readonly lastSeq: number;
  readonly latestSavedServerSeq: number;
  readonly outboxSeqCounter: number;
  readonly mode: ClientMode;
  readonly pendingOp: SignedPendingOp | null;
  readonly unlockProfile?: UnlockProfile;
  readonly lockPolicy?: vault_domain_LockTimerPolicy;
  readonly backupMeta?: BackupReminderMeta;
  readonly deviceAuthEnrollment?: StoredDeviceAuthEnrollment | null;
}

function pulledReminder(meta: PersistedMeta, rows: readonly protocol_PullEntryRow[]): BackupReminderMeta {
  const previous = meta.backupMeta ?? DEFAULT_BACKUP_META;
  if (previous.firstSavedAt) return previous;
  const first = rows.find(row => !row.isDeleted);
  return first ? { ...previous, firstSavedAt: first.editedAt } : previous;
}

function replacementReminder(meta: PersistedMeta, restoredAt?: string): BackupReminderMeta {
  const previous = meta.backupMeta ?? DEFAULT_BACKUP_META;
  const snapshot = restoredAt ? meta.pendingOp?.restore : undefined;
  return {
    ...previous, snoozedUntil: null, localConfirmedExport: null, pendingCoverage: null,
    loadingRestoreCount: snapshot?.expectedCount ?? null, serverCoveredSeq: snapshot?.expectedCount ?? 0,
    ...(snapshot && restoredAt ? { lastRestoreAt: restoredAt, lastRestoreSourceCreatedAt: snapshot.sourceBackupCreatedAt } : {}),
  };
}

export class MutationRefused extends Error {}

export interface LocalSaveGuardOptions {
  readonly checkCurrent?: () => void;
  readonly expectedEntry?: StoredEntryRecord;
  readonly createBank?: boolean;
  readonly requiredBankId?: string | null;
  /** The target is an UpsertTag record. Entries may keep a deleted tag's ID, so no usage proof is needed. */
  readonly tag?: true;
  readonly deleteProof?: {
    readonly entry: StoredEntryRecord;
    readonly drafts: readonly StoredDraftRecord[];
  };
  readonly bankDeleteProof?: {
    readonly entries: readonly StoredEntryRecord[];
    readonly drafts: readonly StoredDraftRecord[];
    readonly lastSeq: number;
  };
  readonly deleteDraftId?: string;
  readonly expectedServerVersion?: number | null;
  readonly requireNotDeleted?: boolean;
  readonly requireDraftExists?: boolean;
}

function requireLiveBank(bank: StoredEntryRecord | undefined): void {
  if (!bank || bank.isDeleted || bank.opKind !== "UpsertBank") throw new MutationRefused("unknown_bank");
}

// Compare the encrypted snapshots too: two unsynced edits may share a changeSeq or timestamp.
function sameSnapshot<T extends StoredEntryRecord | StoredDraftRecord>(a: readonly T[], b: readonly T[]): boolean {
  // Both reads use the same store order (IDB primary key / in-memory Map insertion order).
  return a.length === b.length && a.every((row, i) => JSON.stringify(row) === JSON.stringify(b[i]));
}

// IDs share a single key space. A stale UI action must not change a row's kind or revive a tombstone.
function checkLocalTarget(
  op: protocol_SyncPushOp, guard: LocalSaveGuardOptions, existing: StoredEntryRecord | undefined, meta: PersistedMeta,
  drafts: readonly StoredDraftRecord[],
  bankSnapshot?: { entries: readonly StoredEntryRecord[]; outboxCount: number },
): void {
  if (meta.generation !== op.generation || meta.pendingOp || meta.backupMeta?.loadingRestoreCount != null || meta.mode === "Wiping") {
    throw new MutationRefused("edits_blocked");
  }
  if (guard.expectedEntry && (!existing || !sameSnapshot([guard.expectedEntry], [existing]))) {
    throw new MutationRefused(guard.tag ? "tag_changed" : "entry_changed");
  }
  if (op.opKind === "DeleteEntry" && guard.bankDeleteProof) {
    const proof = guard.bankDeleteProof;
    if (!existing || existing.isDeleted || existing.opKind !== "UpsertBank") throw new MutationRefused("bank_changed");
    if (!bankSnapshot || bankSnapshot.outboxCount || meta.lastSeq !== proof.lastSeq ||
        !sameSnapshot(proof.entries, bankSnapshot.entries) || !sameSnapshot(proof.drafts, drafts)) {
      throw new MutationRefused("bank_usage_unknown");
    }
  } else if (op.opKind === "DeleteEntry" && guard.tag) {
    if (!existing || existing.isDeleted || existing.opKind !== "UpsertTag") throw new MutationRefused("tag_changed");
  } else if (op.opKind === "DeleteEntry") {
    if (!existing || existing.isDeleted || existing.opKind !== "UpsertEntry") throw new MutationRefused("entry_changed");
    const proof = guard.deleteProof;
    if (proof && (!sameSnapshot([proof.entry], [existing]) ||
        !sameSnapshot(proof.drafts, drafts.filter(d => d.targetEntryId === op.entryId)))) {
      throw new MutationRefused("entry_changed");
    }
  } else if (existing && (existing.isDeleted || existing.opKind !== op.opKind)) {
    throw new MutationRefused(op.opKind === "UpsertBank" ? "bank_changed" : op.opKind === "UpsertTag" ? "tag_changed" : "entry_changed");
  }
  if (guard.createBank !== undefined && guard.createBank === !!existing) throw new MutationRefused("bank_changed");
  guard.checkCurrent?.();
}

export type LocalSaveCommitResult =
  | { readonly ok: true; readonly outboxCount: number; readonly outboxMaxSeq: number }
  | {
      readonly ok: false;
      readonly conflict: "Outdated" | "Deleted" | "DraftAlreadyConsumed";
      readonly currentServerVersion: number;
    };

export const DEFAULT_LOCK_POLICY: vault_domain_LockTimerPolicy = {
  idleTimeoutMs: 300_000, // 5 minutes idle
  backgroundTimeoutMs: 60_000, // 1 minute away
};

export interface AccountStore {
  commitLocalSave(syncOp: protocol_SyncPushOp): Promise<{ readonly outboxCount: number; readonly outboxMaxSeq: number }>;
  commitGuardedLocalSave(
    syncOp: protocol_SyncPushOp,
    guard: LocalSaveGuardOptions,
  ): Promise<LocalSaveCommitResult>;
  readOutbox(limit: number): Promise<OutboxRecord[]>;
  commitPushResults(
    ackedOpIds: readonly string[],
    maxAppliedSeq: number,
  ): Promise<{ readonly outboxCount: number; readonly outboxMaxSeq: number }>;
  commitPullPage(rows: readonly protocol_PullEntryRow[], nextSeq: number): Promise<void>;
  wipePriorGeneration(newGeneration: number, restoredAt?: string): Promise<void>;
  persistPendingOp(pending: SignedPendingOp | null, mode: ClientMode, profile?: UnlockProfile): Promise<void>;
  listEntries(): Promise<StoredEntryRecord[]>;
  getEntry(entryId: string): Promise<StoredEntryRecord | null>;
  saveDraft(draft: StoredDraftRecord): Promise<void>;
  deleteDraft(draftId: string): Promise<void>;
  listDrafts(): Promise<StoredDraftRecord[]>;
  countLocalWork(): Promise<{ readonly outboxCount: number; readonly draftCount: number }>;
  getLockPolicy(): Promise<vault_domain_LockTimerPolicy>;
  setLockPolicy(policy: vault_domain_LockTimerPolicy): Promise<void>;
  getBackupReminderMeta(): Promise<BackupReminderMeta>;
  updateBackupReminderMeta(patch: Partial<BackupReminderMeta>, check?: (meta: PersistedMeta) => void): Promise<BackupReminderMeta>;
  getDeviceAuthEnrollment(): Promise<StoredDeviceAuthEnrollment | null>;
  setDeviceAuthEnrollment(enrollment: StoredDeviceAuthEnrollment | null, check?: (previous: StoredDeviceAuthEnrollment | null) => void): Promise<void>;
  getMeta(): Promise<PersistedMeta>;
  wipeAccount(): Promise<void>;
}

const DB_PREFIX = "pwdmngr.account.";
const DB_VERSION = 1;

// Clear the ticket and install its replacement unlock data in one transaction.
function withPendingOp(meta: PersistedMeta, pendingOp: SignedPendingOp | null, mode: ClientMode, profile?: UnlockProfile): PersistedMeta {
  if (profile && meta.unlockProfile && profile.passwordVersion < meta.unlockProfile.passwordVersion) {
    throw new MutationRefused("password_changed_sign_in_required");
  }
  return {
    ...meta, pendingOp, mode,
    ...(profile ? { unlockProfile: profile } : {}),
    ...(profile || mode === "RequiresOnlineSignIn" ? { deviceAuthEnrollment: null } : {}),
  };
}

function openAccountDb(accountId: string): Promise<IDBDatabase> {
  return new Promise((resolve, reject) => {
    const req = indexedDB.open(`${DB_PREFIX}${accountId}`, DB_VERSION);
    req.onupgradeneeded = () => {
      const db = req.result;
      if (!db.objectStoreNames.contains("entries")) {
        db.createObjectStore("entries", { keyPath: "entryId" });
      }
      if (!db.objectStoreNames.contains("outbox")) {
        const os = db.createObjectStore("outbox", { keyPath: "opId" });
        os.createIndex("by_seq", "seq", { unique: true });
      }
      if (!db.objectStoreNames.contains("drafts")) {
        db.createObjectStore("drafts", { keyPath: "draftId" });
      }
      if (!db.objectStoreNames.contains("meta")) {
        db.createObjectStore("meta", { keyPath: "key" });
      }
    };
    req.onsuccess = () => resolve(req.result);
    req.onerror = () => reject(req.error ?? new Error("IndexedDB open failed"));
  });
}

function reqPromise<T>(req: IDBRequest<T>): Promise<T> {
  return new Promise((resolve, reject) => {
    req.onsuccess = () => resolve(req.result);
    req.onerror = () => reject(req.error ?? new Error("IDBRequest failed"));
  });
}

/**
 * CalCalc-style single-transaction atomic IndexedDB helper:
 * aborts on error and resolves ONLY after tx.oncomplete fires.
 */
async function transact<T>(
  db: IDBDatabase,
  stores: readonly string[],
  mode: IDBTransactionMode,
  fn: (tx: IDBTransaction) => Promise<T>,
): Promise<T> {
  const tx = db.transaction([...stores], mode);
  const done = new Promise<void>((resolve, reject) => {
    tx.oncomplete = () => resolve();
    tx.onerror = () => reject(tx.error ?? new Error("IDBTransaction failed"));
    tx.onabort = () => reject(tx.error ?? new Error("IDBTransaction aborted"));
  });
  let result: T;
  try {
    result = await fn(tx);
  } catch (err) {
    try {
      tx.abort();
    } catch {
      // ignore double-abort
    }
    await done.catch(() => undefined);
    throw err;
  }
  await done;
  return result;
}

const DEFAULT_META: PersistedMeta = {
  generation: 1,
  lastSeq: 0,
  latestSavedServerSeq: 0,
  outboxSeqCounter: 0,
  mode: "Locked",
  pendingOp: null,
  lockPolicy: DEFAULT_LOCK_POLICY,
  backupMeta: DEFAULT_BACKUP_META,
};

export class IdbAccountStore implements AccountStore {
  private readonly accountId: string;
  private dbPromise: Promise<IDBDatabase> | null = null;

  constructor(accountId: string) {
    this.accountId = accountId;
  }

  private getDb(): Promise<IDBDatabase> {
    if (!this.dbPromise) {
      this.dbPromise = openAccountDb(this.accountId);
    }
    return this.dbPromise;
  }

  private async readMetaInTx(tx: IDBTransaction): Promise<PersistedMeta> {
    const row = (await reqPromise(tx.objectStore("meta").get("state"))) as
      | { key: string; value: PersistedMeta }
      | undefined;
    return row?.value ?? DEFAULT_META;
  }

  private async writeMetaInTx(tx: IDBTransaction, meta: PersistedMeta): Promise<void> {
    await reqPromise(tx.objectStore("meta").put({ key: "state", value: meta }));
  }

  async commitLocalSave(
    syncOp: protocol_SyncPushOp,
  ): Promise<{ readonly outboxCount: number; readonly outboxMaxSeq: number }> {
    const res = await this.commitGuardedLocalSave(syncOp, {});
    if (!res.ok) throw new Error(`Unexpected unguarded conflict: ${res.conflict}`);
    return { outboxCount: res.outboxCount, outboxMaxSeq: res.outboxMaxSeq };
  }

  async commitGuardedLocalSave(
    syncOp: protocol_SyncPushOp,
    guard: LocalSaveGuardOptions,
  ): Promise<LocalSaveCommitResult> {
    const db = await this.getDb();
    return transact(db, ["entries", "outbox", "drafts", "meta"], "readwrite", async (tx) => {
      const entriesStore = tx.objectStore("entries");
      const draftsStore = tx.objectStore("drafts");

      // A26 Save-as-new idempotency guard: ensure the draft has not already been consumed!
      if (guard.requireDraftExists && guard.deleteDraftId) {
        const existingDraft = (await reqPromise(draftsStore.get(guard.deleteDraftId))) as
          | StoredDraftRecord
          | undefined;
        if (!existingDraft) {
          return { ok: false, conflict: "DraftAlreadyConsumed", currentServerVersion: 0 };
        }
      }

      const existing = (await reqPromise(entriesStore.get(syncOp.entryId))) as
        | StoredEntryRecord
        | undefined;

      // A25/A26 atomic version & deletion guard inside the same IDB transaction
      if (guard.requireNotDeleted && existing?.isDeleted) {
        return { ok: false, conflict: "Deleted", currentServerVersion: existing.changeSeq };
      }
      if (
        guard.expectedServerVersion !== undefined &&
        guard.expectedServerVersion !== null &&
        (existing?.changeSeq ?? 0) !== guard.expectedServerVersion
      ) {
        return { ok: false, conflict: "Outdated", currentServerVersion: existing?.changeSeq ?? 0 };
      }

      const meta = await this.readMetaInTx(tx);
      if (guard.requiredBankId) requireLiveBank(await reqPromise(entriesStore.get(guard.requiredBankId)));
      const drafts = syncOp.opKind === "DeleteEntry" ? await reqPromise(draftsStore.getAll()) as StoredDraftRecord[] : [];
      const bankSnapshot = guard.bankDeleteProof ? {
        entries: await reqPromise(entriesStore.getAll()) as StoredEntryRecord[],
        outboxCount: await reqPromise(tx.objectStore("outbox").count()),
      } : undefined;
      checkLocalTarget(syncOp, guard, existing, meta, drafts, bankSnapshot);
      const nextOutboxSeq = meta.outboxSeqCounter + 1;
      const entryRec: StoredEntryRecord = {
        entryId: syncOp.entryId,
        opKind: syncOp.opKind,
        isDeleted: syncOp.opKind === "DeleteEntry",
        changeSeq: existing?.changeSeq ?? 0,
        editedAt: syncOp.editedAt,
        envelope: syncOp.envelope ?? null,
      };
      await reqPromise(entriesStore.put(entryRec));
      const outRec: OutboxRecord = { seq: nextOutboxSeq, opId: syncOp.opId, syncOp };
      await reqPromise(tx.objectStore("outbox").put(outRec));
      // Only a local delete consumes drafts. Pull tombstones preserve them (A26).
      if (!guard.bankDeleteProof) {
        for (const draft of drafts) {
          if (draft.targetEntryId === syncOp.entryId) await reqPromise(draftsStore.delete(draft.draftId));
        }
      }
      if (guard.deleteDraftId) {
        await reqPromise(draftsStore.delete(guard.deleteDraftId));
      }
      const prevBm = meta.backupMeta ?? DEFAULT_BACKUP_META;
      const nextBm: BackupReminderMeta =
        syncOp.opKind !== "DeleteEntry" && !prevBm.firstSavedAt
          ? { ...prevBm, firstSavedAt: syncOp.editedAt }
          : prevBm;
      await this.writeMetaInTx(tx, { ...meta, outboxSeqCounter: nextOutboxSeq, backupMeta: nextBm });
      const allOut = (await reqPromise(tx.objectStore("outbox").getAll())) as OutboxRecord[];
      guard.checkCurrent?.(); // Throw while still in the transaction so a lock rolls back every write.
      const maxSeq = allOut.reduce((m, r) => (r.seq > m ? r.seq : m), 0);
      return { ok: true, outboxCount: allOut.length, outboxMaxSeq: maxSeq };
    });
  }

  async readOutbox(limit: number): Promise<OutboxRecord[]> {
    const db = await this.getDb();
    return transact(db, ["outbox"], "readonly", async (tx) => {
      const all = (await reqPromise(tx.objectStore("outbox").getAll())) as OutboxRecord[];
      all.sort((a, b) => a.seq - b.seq);
      return all.slice(0, limit);
    });
  }

  async commitPushResults(
    ackedOpIds: readonly string[],
    maxAppliedSeq: number,
  ): Promise<{ readonly outboxCount: number; readonly outboxMaxSeq: number }> {
    const db = await this.getDb();
    return transact(db, ["outbox", "meta"], "readwrite", async (tx) => {
      const outbox = tx.objectStore("outbox");
      for (const id of ackedOpIds) {
        await reqPromise(outbox.delete(id));
      }
      const meta = await this.readMetaInTx(tx);
      const nextSaved = Math.max(meta.latestSavedServerSeq, maxAppliedSeq);
      await this.writeMetaInTx(tx, { ...meta, latestSavedServerSeq: nextSaved });
      const rem = (await reqPromise(outbox.getAll())) as OutboxRecord[];
      const maxSeq = rem.reduce((m, r) => (r.seq > m ? r.seq : m), 0);
      return { outboxCount: rem.length, outboxMaxSeq: maxSeq };
    });
  }

  async commitPullPage(rows: readonly protocol_PullEntryRow[], nextSeq: number): Promise<void> {
    const db = await this.getDb();
    // Note: Intentionally touches ONLY ["entries", "meta"] — NEVER overwrites or deletes drafts (A25/A26)!
    await transact(db, ["entries", "meta"], "readwrite", async (tx) => {
      const entries = tx.objectStore("entries");
      for (const r of rows) {
        const rec: StoredEntryRecord = {
          entryId: r.entryId,
          opKind: r.opKind,
          isDeleted: r.isDeleted,
          changeSeq: r.changeSeq,
          editedAt: r.editedAt,
          envelope: r.envelope ?? null,
        };
        await reqPromise(entries.put(rec));
      }
      const meta = await this.readMetaInTx(tx);
      await this.writeMetaInTx(tx, {
        ...meta,
        lastSeq: nextSeq,
        latestSavedServerSeq: Math.max(meta.latestSavedServerSeq, nextSeq),
        backupMeta: pulledReminder(meta, rows),
      });
    });
  }

  async wipePriorGeneration(newGeneration: number, restoredAt?: string): Promise<void> {
    const db = await this.getDb();
    await transact(db, ["entries", "outbox", "drafts", "meta"], "readwrite", async (tx) => {
      await reqPromise(tx.objectStore("entries").clear());
      await reqPromise(tx.objectStore("outbox").clear());
      await reqPromise(tx.objectStore("drafts").clear());
      const meta = await this.readMetaInTx(tx);
      await this.writeMetaInTx(tx, {
        ...meta,
        generation: newGeneration,
        lastSeq: 0,
        latestSavedServerSeq: 0,
        outboxSeqCounter: 0,
        pendingOp: null,
        mode: meta.mode === "RestoreReadOnly" ? "Locked" : meta.mode,
        backupMeta: replacementReminder(meta, restoredAt),
      });
    });
  }

  async persistPendingOp(pending: SignedPendingOp | null, mode: ClientMode, profile?: UnlockProfile): Promise<void> {
    const db = await this.getDb();
    await transact(db, ["meta"], "readwrite", async (tx) => {
      const meta = await this.readMetaInTx(tx);
      await this.writeMetaInTx(tx, withPendingOp(meta, pending, mode, profile));
    });
  }

  async listEntries(): Promise<StoredEntryRecord[]> {
    const db = await this.getDb();
    return transact(db, ["entries"], "readonly", async (tx) => {
      return (await reqPromise(tx.objectStore("entries").getAll())) as StoredEntryRecord[];
    });
  }

  async getEntry(entryId: string): Promise<StoredEntryRecord | null> {
    const db = await this.getDb();
    return transact(db, ["entries"], "readonly", async (tx) => {
      const row = (await reqPromise(tx.objectStore("entries").get(entryId))) as
        | StoredEntryRecord
        | undefined;
      return row ?? null;
    });
  }

  async saveDraft(draft: StoredDraftRecord): Promise<void> {
    const db = await this.getDb();
    await transact(db, ["drafts"], "readwrite", async (tx) => {
      await reqPromise(tx.objectStore("drafts").put(draft));
    });
  }

  async deleteDraft(draftId: string): Promise<void> {
    const db = await this.getDb();
    await transact(db, ["drafts"], "readwrite", async (tx) => {
      await reqPromise(tx.objectStore("drafts").delete(draftId));
    });
  }

  async listDrafts(): Promise<StoredDraftRecord[]> {
    const db = await this.getDb();
    return transact(db, ["drafts"], "readonly", async (tx) => {
      return (await reqPromise(tx.objectStore("drafts").getAll())) as StoredDraftRecord[];
    });
  }

  async countLocalWork(): Promise<{ readonly outboxCount: number; readonly draftCount: number }> {
    const db = await this.getDb();
    return transact(db, ["outbox", "drafts"], "readonly", async (tx) => {
      const outboxCount = await reqPromise(tx.objectStore("outbox").count());
      const draftCount = await reqPromise(tx.objectStore("drafts").count());
      return { outboxCount, draftCount };
    });
  }

  async getLockPolicy(): Promise<vault_domain_LockTimerPolicy> {
    const meta = await this.getMeta();
    return meta.lockPolicy ?? DEFAULT_LOCK_POLICY;
  }

  async setLockPolicy(policy: vault_domain_LockTimerPolicy): Promise<void> {
    const db = await this.getDb();
    await transact(db, ["meta"], "readwrite", async (tx) => {
      const meta = await this.readMetaInTx(tx);
      await this.writeMetaInTx(tx, { ...meta, lockPolicy: policy });
    });
  }

  async getBackupReminderMeta(): Promise<BackupReminderMeta> {
    const meta = await this.getMeta();
    return meta.backupMeta ?? DEFAULT_BACKUP_META;
  }

  async updateBackupReminderMeta(patch: Partial<BackupReminderMeta>, check?: (meta: PersistedMeta) => void): Promise<BackupReminderMeta> {
    const db = await this.getDb();
    return transact(db, ["meta"], "readwrite", async (tx) => {
      const meta = await this.readMetaInTx(tx);
      check?.(meta);
      const next: BackupReminderMeta = { ...(meta.backupMeta ?? DEFAULT_BACKUP_META), ...patch };
      await this.writeMetaInTx(tx, { ...meta, backupMeta: next });
      check?.(meta);
      return next;
    });
  }

  async getDeviceAuthEnrollment(): Promise<StoredDeviceAuthEnrollment | null> {
    const meta = await this.getMeta();
    return meta.deviceAuthEnrollment ?? null;
  }

  async setDeviceAuthEnrollment(enrollment: StoredDeviceAuthEnrollment | null, check?: (previous: StoredDeviceAuthEnrollment | null) => void): Promise<void> {
    const db = await this.getDb();
    await transact(db, ["meta"], "readwrite", async (tx) => {
      const meta = await this.readMetaInTx(tx);
      const previous = meta.deviceAuthEnrollment ?? null;
      check?.(previous);
      await this.writeMetaInTx(tx, { ...meta, deviceAuthEnrollment: enrollment });
      check?.(previous);
    });
  }

  async getMeta(): Promise<PersistedMeta> {
    const db = await this.getDb();
    return transact(db, ["meta"], "readonly", async (tx) => this.readMetaInTx(tx));
  }

  async wipeAccount(): Promise<void> {
    if (this.dbPromise) {
      const db = await this.dbPromise;
      db.close();
      this.dbPromise = null;
    }
    await new Promise<void>((resolve, reject) => {
      const req = indexedDB.deleteDatabase(`${DB_PREFIX}${this.accountId}`);
      req.onsuccess = () => resolve();
      req.onerror = () => reject(req.error ?? new Error("deleteDatabase failed"));
      req.onblocked = () => resolve();
    });
  }
}

/**
 * Deterministic in-memory implementation of AccountStore for Node 24 integration tests.
 * Uses copy-on-write snapshot commit to preserve identical atomic semantics.
 */
export class InMemoryAccountStore implements AccountStore {
  private entries = new Map<string, StoredEntryRecord>();
  private outbox = new Map<string, OutboxRecord>();
  private drafts = new Map<string, StoredDraftRecord>();
  private meta: PersistedMeta = { ...DEFAULT_META };
  public wiped = false;

  async commitLocalSave(
    syncOp: protocol_SyncPushOp,
  ): Promise<{ readonly outboxCount: number; readonly outboxMaxSeq: number }> {
    const res = await this.commitGuardedLocalSave(syncOp, {});
    if (!res.ok) throw new Error(`Unexpected unguarded conflict: ${res.conflict}`);
    return { outboxCount: res.outboxCount, outboxMaxSeq: res.outboxMaxSeq };
  }

  async commitGuardedLocalSave(
    syncOp: protocol_SyncPushOp,
    guard: LocalSaveGuardOptions,
  ): Promise<LocalSaveCommitResult> {
    if (guard.requireDraftExists && guard.deleteDraftId) {
      if (!this.drafts.has(guard.deleteDraftId)) {
        return { ok: false, conflict: "DraftAlreadyConsumed", currentServerVersion: 0 };
      }
    }
    const existing = this.entries.get(syncOp.entryId);
    if (guard.requireNotDeleted && existing?.isDeleted) {
      return { ok: false, conflict: "Deleted", currentServerVersion: existing.changeSeq };
    }
    if (
      guard.expectedServerVersion !== undefined &&
      guard.expectedServerVersion !== null &&
      (existing?.changeSeq ?? 0) !== guard.expectedServerVersion
    ) {
      return { ok: false, conflict: "Outdated", currentServerVersion: existing?.changeSeq ?? 0 };
    }

    if (guard.requiredBankId) requireLiveBank(this.entries.get(guard.requiredBankId));
    const bankSnapshot = guard.bankDeleteProof ? { entries: [...this.entries.values()], outboxCount: this.outbox.size } : undefined;
    checkLocalTarget(syncOp, guard, existing, this.meta, syncOp.opKind === "DeleteEntry" ? [...this.drafts.values()] : [], bankSnapshot);
    const nextSeq = this.meta.outboxSeqCounter + 1;
    this.entries.set(syncOp.entryId, {
      entryId: syncOp.entryId,
      opKind: syncOp.opKind,
      isDeleted: syncOp.opKind === "DeleteEntry",
      changeSeq: existing?.changeSeq ?? 0,
      editedAt: syncOp.editedAt,
      envelope: syncOp.envelope ?? null,
    });
    this.outbox.set(syncOp.opId, { seq: nextSeq, opId: syncOp.opId, syncOp });
    if (syncOp.opKind === "DeleteEntry" && !guard.bankDeleteProof) {
      for (const draft of this.drafts.values()) {
        if (draft.targetEntryId === syncOp.entryId) this.drafts.delete(draft.draftId);
      }
    }
    if (guard.deleteDraftId) {
      this.drafts.delete(guard.deleteDraftId);
    }
    const prevBm = this.meta.backupMeta ?? DEFAULT_BACKUP_META;
    const nextBm: BackupReminderMeta =
      syncOp.opKind !== "DeleteEntry" && !prevBm.firstSavedAt
        ? { ...prevBm, firstSavedAt: syncOp.editedAt }
        : prevBm;
    this.meta = { ...this.meta, outboxSeqCounter: nextSeq, backupMeta: nextBm };
    let maxSeq = 0;
    for (const r of this.outbox.values()) if (r.seq > maxSeq) maxSeq = r.seq;
    return { ok: true, outboxCount: this.outbox.size, outboxMaxSeq: maxSeq };
  }

  async readOutbox(limit: number): Promise<OutboxRecord[]> {
    return [...this.outbox.values()].sort((a, b) => a.seq - b.seq).slice(0, limit);
  }

  async commitPushResults(
    ackedOpIds: readonly string[],
    maxAppliedSeq: number,
  ): Promise<{ readonly outboxCount: number; readonly outboxMaxSeq: number }> {
    for (const id of ackedOpIds) this.outbox.delete(id);
    this.meta = {
      ...this.meta,
      latestSavedServerSeq: Math.max(this.meta.latestSavedServerSeq, maxAppliedSeq),
    };
    let maxSeq = 0;
    for (const r of this.outbox.values()) if (r.seq > maxSeq) maxSeq = r.seq;
    return { outboxCount: this.outbox.size, outboxMaxSeq: maxSeq };
  }

  async commitPullPage(rows: readonly protocol_PullEntryRow[], nextSeq: number): Promise<void> {
    for (const r of rows) {
      this.entries.set(r.entryId, {
        entryId: r.entryId,
        opKind: r.opKind,
        isDeleted: r.isDeleted,
        changeSeq: r.changeSeq,
        editedAt: r.editedAt,
        envelope: r.envelope ?? null,
      });
    }
    this.meta = {
      ...this.meta,
      lastSeq: nextSeq,
      latestSavedServerSeq: Math.max(this.meta.latestSavedServerSeq, nextSeq),
      backupMeta: pulledReminder(this.meta, rows),
    };
  }

  async wipePriorGeneration(newGeneration: number, restoredAt?: string): Promise<void> {
    this.entries.clear();
    this.outbox.clear();
    this.drafts.clear();
    this.meta = {
      ...this.meta,
      generation: newGeneration,
      lastSeq: 0,
      latestSavedServerSeq: 0,
      outboxSeqCounter: 0,
      pendingOp: null,
      mode: this.meta.mode === "RestoreReadOnly" ? "Locked" : this.meta.mode,
      backupMeta: replacementReminder(this.meta, restoredAt),
    };
  }

  async persistPendingOp(pending: SignedPendingOp | null, mode: ClientMode, profile?: UnlockProfile): Promise<void> {
    this.meta = withPendingOp(this.meta, pending, mode, profile);
  }

  async listEntries(): Promise<StoredEntryRecord[]> {
    return [...this.entries.values()];
  }

  async getEntry(entryId: string): Promise<StoredEntryRecord | null> {
    return this.entries.get(entryId) ?? null;
  }

  async saveDraft(draft: StoredDraftRecord): Promise<void> {
    this.drafts.set(draft.draftId, draft);
  }

  async deleteDraft(draftId: string): Promise<void> {
    this.drafts.delete(draftId);
  }

  async listDrafts(): Promise<StoredDraftRecord[]> {
    return [...this.drafts.values()];
  }

  async countLocalWork(): Promise<{ readonly outboxCount: number; readonly draftCount: number }> {
    return { outboxCount: this.outbox.size, draftCount: this.drafts.size };
  }

  async getLockPolicy(): Promise<vault_domain_LockTimerPolicy> {
    return this.meta.lockPolicy ?? DEFAULT_LOCK_POLICY;
  }

  async setLockPolicy(policy: vault_domain_LockTimerPolicy): Promise<void> {
    this.meta = { ...this.meta, lockPolicy: policy };
  }

  async getBackupReminderMeta(): Promise<BackupReminderMeta> {
    return { ...(this.meta.backupMeta ?? DEFAULT_BACKUP_META) };
  }

  async updateBackupReminderMeta(patch: Partial<BackupReminderMeta>, check?: (meta: PersistedMeta) => void): Promise<BackupReminderMeta> {
    check?.(this.meta);
    const next: BackupReminderMeta = { ...(this.meta.backupMeta ?? DEFAULT_BACKUP_META), ...patch };
    this.meta = { ...this.meta, backupMeta: next };
    return { ...next };
  }

  async getDeviceAuthEnrollment(): Promise<StoredDeviceAuthEnrollment | null> {
    return this.meta.deviceAuthEnrollment ?? null;
  }

  async setDeviceAuthEnrollment(enrollment: StoredDeviceAuthEnrollment | null, check?: (previous: StoredDeviceAuthEnrollment | null) => void): Promise<void> {
    check?.(this.meta.deviceAuthEnrollment ?? null);
    this.meta = { ...this.meta, deviceAuthEnrollment: enrollment };
  }

  async getMeta(): Promise<PersistedMeta> {
    return { ...this.meta };
  }

  async wipeAccount(): Promise<void> {
    this.entries.clear();
    this.outbox.clear();
    this.drafts.clear();
    this.meta = { ...DEFAULT_META };
    this.wiped = true;
  }
}
