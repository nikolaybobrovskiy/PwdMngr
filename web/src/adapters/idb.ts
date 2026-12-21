import type {
  ClientMode,
  protocol_OpTicket,
  protocol_PullEntryRow,
  protocol_SyncPushOp,
} from "../../../generated/ak0/ClientCore/ClientCore.ts";

export interface StoredEntryRecord {
  readonly entryId: string;
  readonly opKind: protocol_PullEntryRow["opKind"];
  readonly isDeleted: boolean;
  readonly changeSeq: number;
  readonly editedAt: string;
  readonly envelope?: protocol_PullEntryRow["envelope"];
}

export interface OutboxRecord {
  readonly seq: number;
  readonly opId: string;
  readonly syncOp: protocol_SyncPushOp;
}

export interface SignedPendingOp {
  readonly ticket: protocol_OpTicket;
  readonly signature: string;
}

export interface PersistedMeta {
  readonly generation: number;
  readonly lastSeq: number;
  readonly latestSavedServerSeq: number;
  readonly outboxSeqCounter: number;
  readonly mode: ClientMode;
  readonly pendingOp: SignedPendingOp | null;
}

export interface AccountStore {
  commitLocalSave(syncOp: protocol_SyncPushOp): Promise<{ readonly outboxCount: number; readonly outboxMaxSeq: number }>;
  readOutbox(limit: number): Promise<OutboxRecord[]>;
  commitPushResults(ackedOpIds: readonly string[], maxAppliedSeq: number): Promise<{ readonly outboxCount: number; readonly outboxMaxSeq: number }>;
  commitPullPage(rows: readonly protocol_PullEntryRow[], nextSeq: number): Promise<void>;
  wipePriorGeneration(newGeneration: number): Promise<void>;
  persistPendingOp(pending: SignedPendingOp | null, mode: ClientMode): Promise<void>;
  listEntries(): Promise<StoredEntryRecord[]>;
  getMeta(): Promise<PersistedMeta>;
  wipeAccount(): Promise<void>;
}

const DB_PREFIX = "pwdmngr.account.";
const DB_VERSION = 1;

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
    const db = await this.getDb();
    return transact(db, ["entries", "outbox", "meta"], "readwrite", async (tx) => {
      const meta = await this.readMetaInTx(tx);
      const nextOutboxSeq = meta.outboxSeqCounter + 1;
      const entryRec: StoredEntryRecord = {
        entryId: syncOp.entryId,
        opKind: syncOp.opKind,
        isDeleted: syncOp.opKind === "DeleteEntry",
        changeSeq: 0,
        editedAt: syncOp.editedAt,
        envelope: syncOp.envelope ?? null,
      };
      await reqPromise(tx.objectStore("entries").put(entryRec));
      const outRec: OutboxRecord = { seq: nextOutboxSeq, opId: syncOp.opId, syncOp };
      await reqPromise(tx.objectStore("outbox").put(outRec));
      await this.writeMetaInTx(tx, { ...meta, outboxSeqCounter: nextOutboxSeq });
      const allOut = (await reqPromise(tx.objectStore("outbox").getAll())) as OutboxRecord[];
      const maxSeq = allOut.reduce((m, r) => (r.seq > m ? r.seq : m), 0);
      return { outboxCount: allOut.length, outboxMaxSeq: maxSeq };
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
      });
    });
  }

  async wipePriorGeneration(newGeneration: number): Promise<void> {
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
      });
    });
  }

  async persistPendingOp(pending: SignedPendingOp | null, mode: ClientMode): Promise<void> {
    const db = await this.getDb();
    await transact(db, ["meta"], "readwrite", async (tx) => {
      const meta = await this.readMetaInTx(tx);
      await this.writeMetaInTx(tx, { ...meta, pendingOp: pending, mode });
    });
  }

  async listEntries(): Promise<StoredEntryRecord[]> {
    const db = await this.getDb();
    return transact(db, ["entries"], "readonly", async (tx) => {
      return (await reqPromise(tx.objectStore("entries").getAll())) as StoredEntryRecord[];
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
  private meta: PersistedMeta = { ...DEFAULT_META };
  public wiped = false;

  async commitLocalSave(
    syncOp: protocol_SyncPushOp,
  ): Promise<{ readonly outboxCount: number; readonly outboxMaxSeq: number }> {
    const nextSeq = this.meta.outboxSeqCounter + 1;
    this.entries.set(syncOp.entryId, {
      entryId: syncOp.entryId,
      opKind: syncOp.opKind,
      isDeleted: syncOp.opKind === "DeleteEntry",
      changeSeq: 0,
      editedAt: syncOp.editedAt,
      envelope: syncOp.envelope ?? null,
    });
    this.outbox.set(syncOp.opId, { seq: nextSeq, opId: syncOp.opId, syncOp });
    this.meta = { ...this.meta, outboxSeqCounter: nextSeq };
    let maxSeq = 0;
    for (const r of this.outbox.values()) if (r.seq > maxSeq) maxSeq = r.seq;
    return { outboxCount: this.outbox.size, outboxMaxSeq: maxSeq };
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
    };
  }

  async wipePriorGeneration(newGeneration: number): Promise<void> {
    this.entries.clear();
    this.outbox.clear();
    this.meta = {
      ...this.meta,
      generation: newGeneration,
      lastSeq: 0,
      latestSavedServerSeq: 0,
      outboxSeqCounter: 0,
      pendingOp: null,
    };
  }

  async persistPendingOp(pending: SignedPendingOp | null, mode: ClientMode): Promise<void> {
    this.meta = { ...this.meta, pendingOp: pending, mode };
  }

  async listEntries(): Promise<StoredEntryRecord[]> {
    return [...this.entries.values()];
  }

  async getMeta(): Promise<PersistedMeta> {
    return { ...this.meta };
  }

  async wipeAccount(): Promise<void> {
    this.entries.clear();
    this.outbox.clear();
    this.meta = { ...DEFAULT_META };
    this.wiped = true;
  }
}
