import { InitialLoadGate, runInitialLoad } from "../web/src/worker/initialLoad.ts";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

import {
  base64ToBytes,
  bytesToBase64,
  loadClientCore,
  type Base64Bytes,
  type ClientCore,
  type ClientMode,
  type ClientState,
  type protocol_PullEntryRow,
  type protocol_SyncPushOp,
  type vault_domain_DraftPayload,
  type vault_domain_LockTimerPolicy,
  type vault_domain_VaultEntryPayload,
} from "../generated/ak0/ClientCore/ClientCore.ts";
import { loadWorkerCore } from "../generated/ak0/WorkerCore/WorkerCore.ts";
import { demoteAdmin, issueAdminInvite, promoteMember } from "../cli/owner_ops.ts";
import {
  InMemoryAccountStore,
  type AccountStore,
  type BackupReminderMeta,
  type LocalSaveCommitResult,
  type LocalSaveGuardOptions,
  type OutboxRecord,
  type PersistedMeta,
  type SignedPendingOp,
  type StoredDraftRecord,
  type StoredEntryRecord,
} from "../web/src/adapters/idb.ts";
import { deriveArgon2idDisposable, type KdfParams } from "../web/src/adapters/kdf.ts";
import { VaultRuntime, type FetchLike } from "../web/src/worker/vaultRuntime.ts";
import { createWorkerHandler } from "../worker/src/app.ts";
import type { PrivacySafeLogEntry, WorkerEnv } from "../worker/src/types.ts";
import { SqliteD1Database } from "./helpers/sqlite_d1.ts";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const migrationPath = path.join(root, "worker", "migrations", "0001_init.sql");
const clientWasmBytes = fs.readFileSync(
  path.join(root, "generated", "ak0", "ClientCore", "ClientCore.wasm"),
);
const workerWasmBytes = fs.readFileSync(
  path.join(root, "generated", "ak0", "WorkerCore", "WorkerCore.wasm"),
);
const kdfWasmBytes = fs.readFileSync(
  path.join(root, "generated", "ak0", "Kdf", "ak0_wasm_kdf.wasm"),
);

const FAST_KDF: KdfParams = { memoryKib: 256, iterations: 2, parallelism: 1 };

/**
 * Fault-injectable AccountStore proxy for A7 QuotaExceededError, mid-pull crash,
 * atomic IDB transaction races, and A20/A21 interrupted wipe tests.
 */
class FaultyAccountStore implements AccountStore {
  public readonly inner: InMemoryAccountStore;
  public failNextGuardedSave = false;
  public failNextSaveDraft = false;
  public failPullPageOnCall = 0; // 1-based pull commit failure
  public pullCommitCalls = 0;
  public failNextWipe = false;
  public beforeGuardedSaveHook: (() => Promise<void>) | null = null;

  constructor(inner = new InMemoryAccountStore()) {
    this.inner = inner;
  }

  commitLocalSave(syncOp: protocol_SyncPushOp) {
    return this.inner.commitLocalSave(syncOp);
  }

  async commitGuardedLocalSave(
    syncOp: protocol_SyncPushOp,
    guard: LocalSaveGuardOptions,
  ): Promise<LocalSaveCommitResult> {
    if (this.beforeGuardedSaveHook) {
      const hook = this.beforeGuardedSaveHook;
      this.beforeGuardedSaveHook = null;
      await hook();
    }
    if (this.failNextGuardedSave) {
      this.failNextGuardedSave = false;
      const err = new Error("QuotaExceededError: simulated storage full");
      err.name = "QuotaExceededError";
      throw err;
    }
    return this.inner.commitGuardedLocalSave(syncOp, guard);
  }

  readOutbox(limit: number): Promise<OutboxRecord[]> {
    return this.inner.readOutbox(limit);
  }

  commitPushResults(ackedOpIds: readonly string[], maxAppliedSeq: number) {
    return this.inner.commitPushResults(ackedOpIds, maxAppliedSeq);
  }

  async commitPullPage(rows: readonly protocol_PullEntryRow[], nextSeq: number): Promise<void> {
    this.pullCommitCalls += 1;
    if (this.failPullPageOnCall > 0 && this.pullCommitCalls === this.failPullPageOnCall) {
      this.failPullPageOnCall = 0;
      throw new Error("Simulated crash mid-pull page commit");
    }
    return this.inner.commitPullPage(rows, nextSeq);
  }

  wipePriorGeneration(newGeneration: number) {
    return this.inner.wipePriorGeneration(newGeneration);
  }

  persistPendingOp(pending: SignedPendingOp | null, mode: ClientMode) {
    return this.inner.persistPendingOp(pending, mode);
  }

  listEntries(): Promise<StoredEntryRecord[]> {
    return this.inner.listEntries();
  }

  getEntry(entryId: string): Promise<StoredEntryRecord | null> {
    return this.inner.getEntry(entryId);
  }

  saveDraft(draft: StoredDraftRecord) {
    if (this.failNextSaveDraft) {
      this.failNextSaveDraft = false;
      return Promise.reject(new DOMException("Quota exceeded", "QuotaExceededError"));
    }
    return this.inner.saveDraft(draft);
  }

  deleteDraft(draftId: string) {
    return this.inner.deleteDraft(draftId);
  }

  listDrafts(): Promise<StoredDraftRecord[]> {
    return this.inner.listDrafts();
  }

  countLocalWork() {
    return this.inner.countLocalWork();
  }

  getLockPolicy(): Promise<vault_domain_LockTimerPolicy> {
    return this.inner.getLockPolicy();
  }

  setLockPolicy(policy: vault_domain_LockTimerPolicy) {
    return this.inner.setLockPolicy(policy);
  }

  getBackupReminderMeta(): Promise<BackupReminderMeta> {
    return this.inner.getBackupReminderMeta();
  }

  updateBackupReminderMeta(patch: Partial<BackupReminderMeta>) {
    return this.inner.updateBackupReminderMeta(patch);
  }

  getDeviceAuthEnrollment() {
    return this.inner.getDeviceAuthEnrollment();
  }

  setDeviceAuthEnrollment(enrollment: import("../web/src/adapters/deviceAuth.ts").StoredDeviceAuthEnrollment | null) {
    return this.inner.setDeviceAuthEnrollment(enrollment);
  }

  getMeta(): Promise<PersistedMeta> {
    return this.inner.getMeta();
  }

  async wipeAccount(): Promise<void> {
    if (this.failNextWipe) {
      this.failNextWipe = false;
      throw new Error("Simulated interrupted wipe");
    }
    return this.inner.wipeAccount();
  }
}

async function createMatrixHarness(initialNow = "2026-09-01T10:00:00Z") {
  let currentNow = new Date(initialNow);
  let minSyncVersion = "1";
  let throttlePush429 = false;
  const pushedBatchSizes: number[] = [];

  const db = new SqliteD1Database(":memory:");
  db.applyMigrationFile(migrationPath);
  const workerCore = await loadWorkerCore(workerWasmBytes);
  const clientCore = await loadClientCore(clientWasmBytes);
  const logs: PrivacySafeLogEntry[] = [];

  const env: WorkerEnv = {
    DB: db,
    TICKET_HMAC_KEY: "slice1d-matrix-synthetic-hmac-secret-0123456789",
    get MIN_SYNC_VERSION() {
      return minSyncVersion;
    },
    ALLOW_TEST_BOOTSTRAP: "true",
    now: () => currentNow,
    logSink: (entry) => logs.push(entry),
  };

  const handler = createWorkerHandler(async () => workerCore);
  const fetchFn: FetchLike = async (input, init) => {
    const urlStr = input instanceof Request ? input.url : String(input);
    const pathname = new URL(urlStr).pathname;
    if (pathname === "/api/sync/push") {
      if (throttlePush429) {
        return new Response(JSON.stringify({ code: "RATE_LIMITED" }), {
          status: 429,
          headers: { "content-type": "application/json" },
        });
      }
      if (typeof init?.body === "string") {
        const parsed = JSON.parse(init.body) as { ops?: unknown[] };
        pushedBatchSizes.push(parsed.ops?.length ?? 0);
      }
    }
    const req = input instanceof Request ? input : new Request(urlStr, init);
    return handler(req, env);
  };

  async function bootstrapDevice(opts?: {
    label?: string;
    accountId?: string;
    vaultKeyB64?: Base64Bytes;
    store?: FaultyAccountStore;
    clientSyncVersion?: number;
    customFetch?: FetchLike;
    onStateChange?: (st: ClientState) => void;
    onNotify?: (code: string) => void;
  }) {
    const resp = await fetchFn("https://pwdmngr.test/api/test/bootstrap", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ accountId: opts?.accountId, deviceLabel: opts?.label ?? "dev" }),
    });
    assert.equal(resp.status, 201);
    const data = (await resp.json()) as { accountId: string; deviceAuthId: string; token: string };
    const vk = opts?.vaultKeyB64 ?? (() => {
      const r = clientCore.generateNewVaultKey();
      assert.equal(r.ok, true);
      if (!r.ok) throw new Error("vk failed");
      return r.value;
    })();
    const store = opts?.store ?? new FaultyAccountStore();
    const meta = await store.getMeta();
    const outbox = await store.readOutbox(1000);
    const initialState: ClientState = {
      accountId: data.accountId,
      deviceAuthId: data.deviceAuthId,
      mode: "Locked",
      sessionEpoch: 1,
      generation: meta.generation,
      lastSeq: meta.lastSeq,
      latestSavedServerSeq: meta.latestSavedServerSeq,
      passwordVersion: 1,
      clientSyncVersion: opts?.clientSyncVersion ?? 1,
      syncPausedUpdate: false,
      activeSyncOpId: null,
      pendingOp: meta.pendingOp?.ticket ?? null,
      serverCoveredSeq: 0,
      restoreBaselineSeq: 0,
      localExport: null,
      outboxCount: outbox.length,
      outboxMaxSeq: outbox.reduce((m, r) => (r.seq > m ? r.seq : m), 0),
      nextOpSeq: 1,
    };
    const rt = new VaultRuntime({
      core: clientCore,
      store,
      apiBaseUrl: "https://pwdmngr.test",
      bearerToken: data.token,
      initialState,
      fetchFn: opts?.customFetch ?? fetchFn,
      now: () => currentNow,
      onStateChange: opts?.onStateChange,
      onNotify: opts?.onNotify,
    });
    rt.unlockWithVaultKey(vk);
    await rt.hydrateUnlockedCache();
    return {
      rt,
      store,
      accountId: data.accountId,
      deviceAuthId: data.deviceAuthId,
      token: data.token,
      vaultKeyB64: vk,
    };
  }

  async function registerRealUser(
    inviteToken: string,
    username: string,
    masterPassword: string,
    deviceLabel = "device",
  ) {
    const idRes = clientCore.generateNewUuid();
    const saltRes = clientCore.generateNewKdfSalt();
    const vkRes = clientCore.generateNewVaultKey();
    assert.equal(idRes.ok && saltRes.ok && vkRes.ok, true);
    if (!idRes.ok || !saltRes.ok || !vkRes.ok) throw new Error("rng");
    const kdf = await deriveArgon2idDisposable(
      kdfWasmBytes,
      masterPassword,
      base64ToBytes(saltRes.value),
      FAST_KDF,
    );
    const kdfB64 = bytesToBase64(kdf.key);
    kdf.key.fill(0);
    const kek = clientCore.deriveAccountKek(kdfB64, idRes.value);
    const verifier = clientCore.deriveAccountAuthVerifier(kdfB64, idRes.value);
    assert.equal(kek.ok && verifier.ok, true);
    if (!kek.ok || !verifier.ok) throw new Error("hkdf");
    const wrapped = clientCore.wrapAccountVaultKey(kek.value, idRes.value, 1, vkRes.value);
    assert.equal(wrapped.ok, true);
    if (!wrapped.ok) throw new Error("wrap");

    const resp = await fetchFn("https://pwdmngr.test/api/auth/register", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        token: inviteToken,
        accountId: idRes.value,
        username,
        authVerifier: verifier.value,
        kdfSalt: saltRes.value,
        kdfMemoryKib: FAST_KDF.memoryKib,
        kdfIterations: FAST_KDF.iterations,
        kdfParallelism: FAST_KDF.parallelism,
        wrappedVaultKey: wrapped.value,
        deviceLabel,
      }),
    });
    return {
      status: resp.status,
      body: (await resp.json()) as Record<string, unknown>,
      accountId: idRes.value,
      authVerifier: verifier.value,
      vaultKeyB64: vkRes.value,
    };
  }

  return {
    db,
    workerCore,
    clientCore,
    fetchFn,
    logs,
    pushedBatchSizes,
    bootstrapDevice,
    registerRealUser,
    setMinSyncVersion(v: string) {
      minSyncVersion = v;
    },
    setThrottlePush429(on: boolean) {
      throttlePush429 = on;
    },
    advanceMs(ms: number) {
      currentNow = new Date(currentNow.getTime() + ms);
    },
    getNow() {
      return currentNow;
    },
    isoNow() {
      return currentNow.toISOString().replace(/\.\d{3}Z$/, "Z");
    },
    close() {
      db.close();
    },
  };
}

function makeDraft(
  core: ClientCore,
  entry: vault_domain_VaultEntryPayload,
  nowUtc: string,
  opts?: { draftId?: string; targetEntryId?: string | null; baseServerVersion?: number },
): vault_domain_DraftPayload {
  const id = core.generateNewUuid();
  assert.equal(id.ok, true);
  if (!id.ok) throw new Error("uuid");
  return {
    draftId: opts?.draftId ?? id.value,
    targetEntryId: opts?.targetEntryId ?? null,
    baseServerVersion: opts?.baseServerVersion ?? 0,
    updatedAt: nowUtc,
    entry,
  };
}

const deletionNote: vault_domain_VaultEntryPayload = {
  schemaVersion: 1, entryType: "SimpleNote", title: "Local note", favorite: false, simpleNote: { body: "" },
};

test("B25: an interrupted incoming sync stays visible until retry finishes, even with no outbox", async () => {
  const h = await createMatrixHarness();
  try {
    let failPull = false, checks = 0, pulls = 0;
    const source = await h.bootstrapDevice();
    const receiver = await h.bootstrapDevice({
      accountId: source.accountId, vaultKeyB64: source.vaultKeyB64,
      customFetch: async (input, init) => {
        const path = new URL(input instanceof Request ? input.url : String(input)).pathname;
        if (path === "/api/status") checks++;
        if (path === "/api/sync/changes") {
          pulls++;
          if (failPull) return new Response(null, { status: 503 });
        }
        return h.fetchFn(input, init);
      },
    });
    const { rt, store } = receiver;
    rt.triggerSyncNow();
    await rt.whenIdle();
    const baseline = rt.getSyncProgress().lastSyncAt;
    assert.ok(baseline);
    h.advanceMs(1000);
    const saved = await source.rt.saveDraftEntry({ draft: makeDraft(h.clientCore, deletionNote, h.isoNow()) });
    assert.ok(saved.ok);
    await source.rt.whenIdle();
    failPull = true;
    rt.pollTick();
    await rt.whenIdle();
    assert.ok(pulls > 0);
    assert.equal(rt.getState().outboxCount, 0);
    assert.equal(rt.getSyncProgress().failed, true);
    assert.equal(rt.getSyncProgress().lastSyncAt, baseline);
    assert.equal((await store.listEntries()).length, 0);
    const before = checks;
    h.advanceMs(1000);
    failPull = false;
    rt.triggerSyncNow();
    rt.pollTick();
    rt.triggerSync();
    assert.equal(rt.getSyncProgress().failed, true, "starting a retry is not a successful sync");
    await rt.whenIdle();
    assert.equal(checks, before + 1, "coalesce overlapping triggers");
    assert.equal(rt.getSyncProgress().failed, false);
    assert.equal(rt.getSyncProgress().lastSyncAt, h.isoNow());
    assert.equal((await store.listEntries()).length, 1);
    assert.equal(rt.searchVault().items.length, 1);
  } finally { h.close(); }
});

for (const route of ["/api/status", "/api/sync/push", "/api/sync/changes"]) {
  test(`B25: timeout while reading ${route} keeps local data and permits retry`, async (t: test.TestContext) => {
    const h = await createMatrixHarness();
    try {
      const peer = await h.bootstrapDevice();
      let stalled = false, reached = false;
      const deadlines: AbortController[] = [];
      t.mock.method(AbortSignal, "timeout", (ms: number) => {
        assert.ok(ms > 0 && ms <= 30_000);
        const timer = new AbortController();
        deadlines.push(timer);
        return timer.signal;
      });
      const { rt } = await h.bootstrapDevice({
        accountId: peer.accountId, vaultKeyB64: peer.vaultKeyB64,
        customFetch: async (input, init) => {
          const path = new URL(input instanceof Request ? input.url : String(input)).pathname;
          const response = await h.fetchFn(input, init);
          if (!stalled || path !== route) return response;
          reached = true;
          // The server may have committed the push before the response body stalls.
          const body = response.json.bind(response);
          response.json = async () => {
            for (const timer of deadlines) timer.abort(new DOMException("timeout", "TimeoutError"));
            init?.signal?.throwIfAborted();
            return body();
          };
          return response;
        },
      });
      rt.setOnline(false);
      assert.ok((await rt.saveDraftEntry({ draft: makeDraft(h.clientCore, deletionNote, h.isoNow()) })).ok);
      if (route === "/api/sync/changes") {
        assert.ok((await peer.rt.saveDraftEntry({ draft: makeDraft(h.clientCore, deletionNote, h.isoNow()) })).ok);
        await peer.rt.whenIdle();
      }
      stalled = true;
      rt.setOnline(true);
      rt.triggerSyncNow();
      await rt.whenIdle();
      assert.ok(reached);
      assert.equal(rt.getSyncProgress().failed, true, "deadline must interrupt the response body");
      assert.equal(rt.getSyncProgress().lastSyncAt, null);
      assert.ok(rt.getState().activeSyncOpId == null, "timeout must release the active operation");
      assert.equal(rt.getState().outboxCount, route === "/api/sync/changes" ? 0 : 1);
      assert.equal(rt.searchVault().items.length, 1);
      stalled = false;
      rt.triggerSyncNow();
      await rt.whenIdle();
      assert.equal(rt.getSyncProgress().failed, false);
      assert.ok(rt.getSyncProgress().lastSyncAt);
      assert.equal(rt.getState().outboxCount, 0);
      assert.equal(rt.searchVault().items.length, route === "/api/sync/changes" ? 2 : 1);
    } finally { h.close(); }
  });
}

test("B25: a late failed status must not mark the next unlocked session as failed", async () => {
  const h = await createMatrixHarness();
  try {
    let release!: () => void;
    const delayed = new Promise<void>(resolve => { release = resolve; });
    let blocked = false;
    const dev = await h.bootstrapDevice({ customFetch: async (input, init) => {
      if (new URL(input instanceof Request ? input.url : String(input)).pathname === "/api/status") {
        blocked = true;
        await delayed;
        return new Response(null, { status: 503 });
      }
      return h.fetchFn(input, init);
    } });
    dev.rt.pollTick();
    assert.ok(blocked);
    dev.rt.lock();
    dev.rt.unlockWithVaultKey(dev.vaultKeyB64);
    release();
    await dev.rt.whenIdle();
    assert.equal(dev.rt.getState().mode, "Unlocked");
    assert.equal(dev.rt.getSyncProgress().failed, false, "stale status changed the next session");
    assert.equal(dev.rt.getNextPollDelayMs(), 60_000);
  } finally { h.close(); }
});

test("B1: real runtime must not admit a fully transferred but unreadable entry", async () => {
  const h = await createMatrixHarness();
  try {
    const sender = await h.bootstrapDevice();
    const saved = await sender.rt.saveDraftEntry({ draft: makeDraft(h.clientCore, deletionNote, h.isoNow()) });
    if (!saved.ok) throw new Error("fixture save failed");
    const gate = new InitialLoadGate();
    const receiver = await h.bootstrapDevice({ accountId: sender.accountId });
    gate.begin(receiver.rt);
    const result = await runInitialLoad(receiver.rt, gate);
    assert.equal((await receiver.store.listEntries()).length, 1);
    assert.equal(result.ok, false, "sync completed but the entry could not be opened");
    assert.equal(receiver.rt.isUnlockedInMemory(), false);
    const retry = await h.bootstrapDevice({ accountId: sender.accountId, vaultKeyB64: sender.vaultKeyB64 });
    gate.begin(retry.rt);
    assert.ok((await runInitialLoad(retry.rt, gate)).ok);
    assert.ok(await retry.rt.openEntryDetail(saved.entryId));
  } finally { h.close(); }
});

test("B7: local deletion consumes all and only drafts targeting the deleted entry", async () => {
  const h = await createMatrixHarness();
  try {
    const { rt, store } = await h.bootstrapDevice();
    const saved = await rt.saveDraftEntry({ draft: makeDraft(h.clientCore, deletionNote, h.isoNow()) });
    if (!saved.ok) throw new Error("seed save failed");
    const { entryId } = saved;
    rt.setOnline(false);
    const unrelated = makeDraft(h.clientCore, deletionNote, h.isoNow(), { draftId: entryId });
    for (const draft of [unrelated, ...[1, 2].map(() => makeDraft(h.clientCore, deletionNote, h.isoNow(), { targetEntryId: entryId }))]) {
      assert.ok((await rt.saveLocalDraft(draft)).ok);
    }
    rt.deleteEntry(entryId);
    await rt.whenIdle();
    assert.equal((await store.getEntry(entryId))?.isDeleted, true);
    assert.deepEqual((await store.readOutbox(10)).map(r => r.syncOp.opKind), ["DeleteEntry"]);
    assert.deepEqual((await store.listDrafts()).map(d => d.draftId), [unrelated.draftId]);
    assert.equal((await rt.listDraftStatuses()).length, 1);
  } finally { h.close(); }
});

test("B7: stale confirmation, lock and quota failure preserve the entry, drafts and outbox", async () => {
  const h = await createMatrixHarness();
  try {
    const { rt, store, vaultKeyB64 } = await h.bootstrapDevice();
    const saved = await rt.saveDraftEntry({ draft: makeDraft(h.clientCore, deletionNote, h.isoNow()) });
    if (!saved.ok) throw new Error("seed save failed");
    const { entryId } = saved;
    const original = await store.getEntry(entryId);
    if (!original) throw new Error("missing seed");
    rt.setOnline(false);
    const draft = makeDraft(h.clientCore, deletionNote, h.isoNow(), { targetEntryId: entryId });
    assert.ok((await rt.saveLocalDraft(draft)).ok);
    const remove = (version: number, hasDraft: boolean) => rt.deleteSavedEntry(entryId, version, hasDraft);
    const seq = original.changeSeq;
    assert.equal((await remove(seq, false)).ok, false);
    assert.equal((await remove(seq + 1, true)).ok, false);
    store.failNextGuardedSave = true;
    assert.deepEqual(await remove(seq, true), { ok: false, code: "local_storage_error" });
    store.beforeGuardedSaveHook = async () => { rt.lock(); };
    assert.deepEqual(await remove(seq, true), { ok: false, code: "vault_locked" });
    rt.unlockWithVaultKey(vaultKeyB64);
    await rt.hydrateUnlockedCache();
    store.beforeGuardedSaveHook = async () => {
      const [row] = await store.listDrafts();
      await store.inner.saveDraft({ ...row, updatedAt: "2026-09-01T10:01:00Z" });
    };
    assert.equal((await remove(seq, true)).ok, false);
    assert.deepEqual(await store.getEntry(entryId), original);
    assert.deepEqual(await store.countLocalWork(), { outboxCount: 0, draftCount: 1 });
    assert.deepEqual(await remove(seq, true), { ok: true });
    assert.equal((await store.getEntry(entryId))?.isDeleted, true);
    assert.deepEqual(await store.countLocalWork(), { outboxCount: 1, draftCount: 0 });
    assert.equal((await remove(seq, false)).ok, false);
  } finally { h.close(); }
});

test("B7/B11: bank write failures are per operation, and wrong-kind writes cannot replace a live row", async () => {
  const h = await createMatrixHarness();
  try {
    const { rt, store } = await h.bootstrapDevice();
    rt.setOnline(false);
    const failOnce = store.inner.commitGuardedLocalSave.bind(store.inner);
    let remainingFailures = 1;
    store.inner.commitGuardedLocalSave = async (op, guard) => {
      if (remainingFailures-- > 0) throw new DOMException("Quota exceeded", "QuotaExceededError");
      return failOnce(op, guard);
    };
    const [failed, saved] = await Promise.all(["Failed", "Saved"].map(name => rt.saveBank({ name, archived: false })));
    assert.deepEqual(failed, { ok: false, code: "local_storage_error" });
    if (!saved.ok) throw new Error("bank save failed");
    const note = await rt.saveDraftEntry({ draft: makeDraft(h.clientCore, deletionNote, h.isoNow()) });
    if (!note.ok) throw new Error("note save failed");
    const before = await store.listEntries();
    const work = await store.readOutbox(10);
    assert.equal((await rt.saveBank({ bankId: note.entryId, name: "Invalid", archived: false })).ok, false);
    rt.deleteEntry(saved.bankId);
    await rt.whenIdle();
    assert.deepEqual(await store.listEntries(), before);
    assert.deepEqual(await store.readOutbox(10), work);
  } finally { h.close(); }
});

function linkedCard(bankId: string): vault_domain_VaultEntryPayload {
  return {
    schemaVersion: 1, entryType: "PaymentCard", title: "Synthetic card", favorite: false,
    card: { bankId, cardholder: "", cardNumber: "", expiration: "", cvv: "", pin: "", notes: "" },
  };
}

test("B11: require a fresh successful sync; delete by tombstone, not archive", async () => {
  const h = await createMatrixHarness();
  try {
    let fail = false, checks = 0;
    const { rt, store, accountId, vaultKeyB64 } = await h.bootstrapDevice({ customFetch: async (input, init) => {
      if (String(input).endsWith("/api/status")) {
        checks++;
        if (fail) throw new Error("offline");
      }
      return h.fetchFn(input, init);
    } });
    const saved = await rt.saveBank({ name: "Unused bank", archived: false });
    if (!saved.ok) throw new Error("seed bank failed");
    const { bankId } = saved;
    const row = await store.getEntry(bankId);
    if (!row) throw new Error("missing seed bank");
    const remove = (seq = row.changeSeq) => rt.deleteBank(bankId, seq);
    rt.setOnline(false);
    assert.deepEqual(await remove(), { ok: false, code: "bank_sync_required" });
    rt.setOnline(true);
    fail = true;
    const priorChecks = checks;
    assert.deepEqual(await remove(), { ok: false, code: "bank_sync_required" });
    assert.equal(checks, priorChecks + 1);
    fail = false;
    assert.deepEqual(await remove(row.changeSeq + 1), { ok: false, code: "bank_changed" });
    store.failNextGuardedSave = true;
    assert.deepEqual(await remove(), { ok: false, code: "local_storage_error" });
    assert.deepEqual(await store.getEntry(bankId), row);
    assert.equal((await store.readOutbox(1)).length, 0);
    h.setThrottlePush429(true);
    assert.deepEqual(await remove(), { ok: true });
    const [del] = await store.readOutbox(2);
    assert.equal(del.syncOp.opKind, "DeleteEntry");
    assert.equal(del.syncOp.entryId, bankId);
    assert.equal(del.syncOp.envelope ?? null, null);
    assert.equal((await store.getEntry(bankId))?.isDeleted, true);
    assert.equal(rt.listManagedBanks().length, 0);
    assert.equal((await rt.saveBank({ bankId, name: "Stale edit", archived: false })).ok, false);
    h.setThrottlePush429(false);
    rt.triggerSyncNow();
    await rt.whenIdle();
    const remote = await h.bootstrapDevice({ accountId, vaultKeyB64 });
    remote.rt.triggerSyncNow();
    await remote.rt.whenIdle();
    assert.equal((await remote.store.getEntry(bankId))?.isDeleted, true);
  } finally { h.close(); }
});

test("B11: local unfinished drafts and a freshly pulled card block deletion, including legacy archived links", async () => {
  const h = await createMatrixHarness();
  try {
    const a = await h.bootstrapDevice();
    const saved = await a.rt.saveBank({ name: "Linked bank", archived: false });
    if (!saved.ok) throw new Error("seed bank failed");
    const { bankId } = saved;
    const seq = (await a.store.getEntry(bankId))!.changeSeq;
    const remove = () => a.rt.deleteBank(bankId, seq);
    const d = makeDraft(h.clientCore, { ...linkedCard(bankId), title: "" }, h.isoNow());
    assert.ok((await a.rt.saveLocalDraft(d)).ok);
    const [draft] = await a.store.listDrafts();
    await a.rt.discardDraft(d.draftId);
    await a.store.saveDraft(draft); // Another writer: deliberately absent from the decrypted cache.
    assert.deepEqual(await remove(), { ok: false, code: "bank_in_use_drafts" });
    await a.store.deleteDraft(draft.draftId);
    const b = await h.bootstrapDevice({ accountId: a.accountId, vaultKeyB64: a.vaultKeyB64 });
    b.rt.triggerSyncNow();
    await b.rt.whenIdle();
    const card = await b.rt.saveDraftEntry({ draft: makeDraft(h.clientCore, linkedCard(bankId), h.isoNow()) });
    if (!card.ok) throw new Error("remote card failed");
    assert.equal(await a.store.getEntry(card.entryId), null);
    assert.deepEqual(await remove(), { ok: false, code: "bank_in_use_cards" });
    h.advanceMs(2000);
    assert.ok((await a.rt.saveBank({ bankId, name: "Linked bank", archived: true })).ok);
    const archived = (await a.store.getEntry(bankId))!;
    assert.deepEqual(await a.rt.deleteBank(bankId, archived.changeSeq), { ok: false, code: "bank_in_use_cards" });
    assert.equal((await a.rt.openEntryDetail(card.entryId))?.bankArchived, true);
    assert.deepEqual(await a.store.getEntry(bankId), archived);
    assert.deepEqual(await a.store.readOutbox(1), []);
  } finally { h.close(); }
});

test("B11: unreadable data, a late draft or lock at commit all preserve the bank", async () => {
  const h = await createMatrixHarness();
  try {
    const { rt, store } = await h.bootstrapDevice();
    const result = await rt.saveBank({ name: "Under review", archived: false });
    if (!result.ok) throw new Error("bank failed");
    const { bankId } = result;
    const original = (await store.getEntry(bankId))!;
    const remove = () => rt.deleteBank(bankId, original.changeSeq);
    const draft = makeDraft(h.clientCore, linkedCard(bankId), h.isoNow());
    assert.ok((await rt.saveLocalDraft(draft)).ok);
    const [linked] = await store.listDrafts();
    await store.saveDraft({ ...linked, envelope: { ...linked.envelope, ciphertext: "" } });
    assert.deepEqual(await remove(), { ok: false, code: "bank_usage_unknown" });
    await rt.discardDraft(draft.draftId);
    store.beforeGuardedSaveHook = () => store.saveDraft(linked);
    assert.deepEqual(await remove(), { ok: false, code: "bank_usage_unknown" });
    assert.deepEqual(await store.listDrafts(), [linked]);
    await rt.discardDraft(draft.draftId);
    store.beforeGuardedSaveHook = async () => { rt.lock(); };
    assert.deepEqual(await remove(), { ok: false, code: "vault_locked" });
    assert.deepEqual(await store.getEntry(bankId), original);
    assert.deepEqual(await store.readOutbox(1), []);
  } finally { h.close(); }
});

test("B11: an already planned card cannot commit against a bank tombstoned before the write", async () => {
  const h = await createMatrixHarness();
  try {
    const { rt, store } = await h.bootstrapDevice();
    const saved = await rt.saveBank({ name: "Soon removed", archived: false });
    if (!saved.ok) throw new Error("bank failed");
    const { bankId } = saved;
    const draft = makeDraft(h.clientCore, linkedCard(bankId), h.isoNow());
    assert.ok((await rt.saveLocalDraft(draft)).ok);
    rt.setOnline(false);
    store.beforeGuardedSaveHook = () => store.commitPullPage([{
      entryId: bankId, opKind: "DeleteEntry", isDeleted: true, editedAt: h.isoNow(), changeSeq: 2, envelope: null,
    }], 2);
    assert.deepEqual(await rt.saveDraftEntry({ draft }), { ok: false, decision: { kind: "Rejected", code: "unknown_bank" } });
    assert.deepEqual(await store.countLocalWork(), { outboxCount: 0, draftCount: 1 });
    assert.equal((await store.listEntries()).length, 1);
  } finally { h.close(); }
});

test("B11: a late offline card stays readable and can be unlinked without resurrecting its bank", async () => {
  const h = await createMatrixHarness();
  try {
    const a = await h.bootstrapDevice();
    const saved = await a.rt.saveBank({ name: "Bank", archived: false });
    if (!saved.ok) throw new Error("bank failed");
    const { bankId } = saved;
    const b = await h.bootstrapDevice({ accountId: a.accountId, vaultKeyB64: a.vaultKeyB64 });
    b.rt.triggerSyncNow();
    await b.rt.whenIdle();
    b.rt.setOnline(false);
    const card = await b.rt.saveDraftEntry({ draft: makeDraft(h.clientCore, linkedCard(bankId), h.isoNow()) });
    if (!card.ok) throw new Error("offline save failed");
    assert.deepEqual(await a.rt.deleteBank(bankId, (await a.store.getEntry(bankId))!.changeSeq), { ok: true });
    b.rt.setOnline(true);
    for (const dev of [b, a]) {
      dev.rt.triggerSyncNow();
      await dev.rt.whenIdle();
      assert.equal((await dev.store.getEntry(bankId))?.isDeleted, true);
      const detail = await dev.rt.openEntryDetail(card.entryId);
      assert.equal(detail?.entry.payload.card?.bankId, bankId);
      assert.equal(detail?.bankName, null);
    }
    // Never hand the user a backup containing a link that our own reader rejects.
    const backup = a.rt.exportPlaintextBackup({ freshAuthVerified: true, plaintextWarningAccepted: true });
    assert.equal(backup.ok, false, "backup must not silently contain an invalid bank link");
    if (!backup.ok) assert.equal(backup.code, "backup_missing_bank");
    assert.equal(a.rt.getPendingExportConfirmation(), null);
    const fixturePass = "Aa1!" + crypto.randomUUID();
    const enc = await a.rt.exportEncryptedBackup({ freshAuthVerified: true, filePassword: fixturePass,
      confirmFilePassword: fixturePass, kdfWasmSource: kdfWasmBytes, kdfParams: { memoryKib: 256, iterations: 2, parallelism: 1 } });
    assert.ok(!enc.ok && enc.code === "backup_missing_bank");
    const entry = (await a.rt.openEntryDetail(card.entryId))!.entry;
    h.advanceMs(2000);
    const repair = makeDraft(h.clientCore, { ...entry.payload, card: { ...entry.payload.card!, bankId: null } },
      h.isoNow(), { targetEntryId: entry.entryId, baseServerVersion: entry.changeSeq });
    assert.ok((await a.rt.saveDraftEntry({ draft: repair })).ok);
    const repaired = await a.rt.openEntryDetail(entry.entryId);
    assert.ok(repaired?.entry.payload.card);
    assert.equal(repaired?.entry.payload.card?.bankId ?? null, null);
    const after = a.rt.exportPlaintextBackup({ freshAuthVerified: true, plaintextWarningAccepted: true });
    assert.ok(after.ok && (await a.rt.validateBackupOffline({ fileJson: after.exported.fileJson })).ok);
    assert.equal((await a.store.getEntry(bankId))?.isDeleted, true);
  } finally { h.close(); }
});

test("Slice 1D [A1-A3]: Non-reentrant dispatch queue, CancelOp abort racing late reply, and post-wipe fencing", async () => {
  const h = await createMatrixHarness();
  try {
    // 1. Non-reentrant queue test: observer dispatches LockRequested synchronously during drain
    let reentrantTriggered = false;
    const seenModes: string[] = [];
    let rtRef: VaultRuntime | null = null;
    const dev = await h.bootstrapDevice({
      label: "non-reentrant",
      onStateChange: (st) => {
        seenModes.push(st.mode);
        if (!reentrantTriggered && st.activeSyncOpId !== null && rtRef) {
          reentrantTriggered = true;
          // Dispatching synchronously inside onStateChange MUST queue cleanly, never re-enter clientStep!
          rtRef.dispatch({ kind: "LockRequested" });
        }
      },
    });
    rtRef = dev.rt;
    dev.rt.triggerSyncNow();
    await dev.rt.whenIdle();
    assert.equal(reentrantTriggered, true);
    assert.equal(dev.rt.getState().mode, "Locked");
    assert.equal(dev.rt.isUnlockedInMemory(), false);
    assert.equal(seenModes[seenModes.length - 1], "Locked");

    // 2. CancelOp racing an in-flight network request (abort fires + late response fenced!)
    let aborted = false;
    let releaseDelayedStatus: (() => void) | null = null;
    const delayedFetch: FetchLike = async (input, init) => {
      const url = input instanceof Request ? input.url : String(input);
      if (url.endsWith("/api/status")) {
        init?.signal?.addEventListener("abort", () => {
          aborted = true;
        });
        await new Promise<void>((resolve) => {
          releaseDelayedStatus = resolve;
        });
        // Even if fetch resolves late ignoring signal, epoch fence drops it!
        return new Response(
          JSON.stringify({
            status: "Active",
            activeGeneration: 1,
            headSeq: 99,
            contentRevision: 99,
            passwordVersion: 1,
            minSyncVersion: 1,
            coveredServerSeq: 0,
          }),
          { status: 200, headers: { "content-type": "application/json" } },
        );
      }
      return h.fetchFn(input, init);
    };
    const dev2 = await h.bootstrapDevice({ label: "cancel-race", customFetch: delayedFetch });
    dev2.rt.triggerSyncNow();
    // Lock mid-flight -> emits CancelOp -> aborts AbortController & bumps sessionEpoch
    dev2.rt.lock();
    assert.equal(aborted, true, "CancelOp MUST physically abort in-flight fetch AbortController");
    releaseDelayedStatus!();
    await dev2.rt.whenIdle();
    assert.equal(dev2.rt.getState().mode, "Locked");
    assert.equal(dev2.rt.getState().lastSeq, 0, "late reply from old epoch must NOT pull entries while locked");
  } finally {
    h.close();
  }
});

test("Slice 1D [A4/A5/A7/A24]: Single-entry delta upload, delete-before-create, QuotaExceededError retry, crash mid-pull page & HTTP 429 throttle", async () => {
  const h = await createMatrixHarness();
  try {
    const devA = await h.bootstrapDevice({ label: "sync-A" });
    const devB = await h.bootstrapDevice({
      label: "sync-B",
      accountId: devA.accountId,
      vaultKeyB64: devA.vaultKeyB64,
    });

    // 1. A4: Seed 20 entries, sync, then modify ONLY 1 -> push MUST upload exactly 1 op (0 unchanged!)
    const entryIds: string[] = [];
    devA.rt.setOnline(false);
    for (let i = 0; i < 20; i++) {
      const r = await devA.rt.saveDraftEntry({
        draft: makeDraft(
          h.clientCore,
          {
            schemaVersion: 1,
            entryType: "Password",
            title: `Entry ${i + 1}`,
            favorite: false,
            password: { username: `u${i}`, password: `p${i}`, notes: "" },
          },
          h.isoNow(),
        ),
      });
      assert.equal(r.ok, true);
      if (r.ok) entryIds.push(r.entryId);
    }
    devA.rt.setOnline(true);
    devA.rt.triggerSyncNow();
    await devA.rt.whenIdle();

    h.pushedBatchSizes.length = 0;
    h.advanceMs(2_000);
    const targetId = entryIds[5];
    const editOne = makeDraft(
      h.clientCore,
      {
        schemaVersion: 1,
        entryType: "Password",
        title: "Entry 6 Modified Only",
        favorite: true,
        password: { username: "u5", password: "new-p5", notes: "" },
      },
      h.isoNow(),
      { draftId: targetId, targetEntryId: targetId, baseServerVersion: 6 },
    );
    await devA.rt.saveLocalDraft(editOne);
    assert.equal((await devA.rt.saveDraftEntry({ draft: editOne })).ok, true);
    await devA.rt.whenIdle();
    assert.deepEqual(h.pushedBatchSizes, [1], "editing 1 of 20 entries MUST upload exactly 1 op");

    // 2. A5: Deletion BEFORE creation — tombstone for unseen ID blocks later UpsertEntry!
    const unseenId = h.clientCore.generateNewUuid();
    assert.equal(unseenId.ok, true);
    if (!unseenId.ok) throw new Error("uuid");
    const preDelRes = h.workerCore.evaluatePushBatch(
      1,
      21,
      21,
      "2026-09-01T10:05:00Z",
      [
        {
          opId: "10000001-0000-4000-8000-000000000001",
          generation: 1,
          entryId: unseenId.value,
          opKind: "DeleteEntry",
          editedAt: "2026-09-01T10:04:00Z",
          envelope: null,
        },
        {
          opId: "10000002-0000-4000-8000-000000000002",
          generation: 1,
          entryId: unseenId.value,
          opKind: "UpsertEntry",
          editedAt: "2026-09-01T10:05:00Z",
          envelope: { nonce: bytesToBase64(new Uint8Array(24)), ciphertext: bytesToBase64(new Uint8Array(32)) },
        },
      ],
      {},
      {},
    );
    assert.equal(preDelRes.results[0].status, "Applied");
    assert.equal(preDelRes.results[1].status, "Deleted", "delete-before-create MUST reject subsequent create");

    // 3. A7: QuotaExceededError (storage full BEFORE oncomplete) -> rolled back cleanly, retry succeeds!
    const quotaDraft = makeDraft(
      h.clientCore,
      {
        schemaVersion: 1,
        entryType: "SimpleNote",
        title: "Storage Full Retry Note",
        favorite: false,
        simpleNote: { body: "must survive retry" },
      },
      h.isoNow(),
    );
    // B27: failed local draft persistence returns a typed error, stays retryable.
    devA.store.failNextSaveDraft = true;
    const draftFail = await devA.rt.saveLocalDraft(quotaDraft);
    assert.deepEqual(draftFail, { ok: false, code: "draft_storage_error" });
    assert.equal((await devA.store.listDrafts()).length, 0, "failed draft write persists nothing");
    assert.equal(devA.rt.getDecryptedDraft(quotaDraft.draftId), null, "failed draft not cached");
    assert.deepEqual(await devA.rt.saveLocalDraft(quotaDraft), { ok: true });
    devA.store.failNextGuardedSave = true;
    devA.rt.setOnline(false);
    const failedSave = await devA.rt.saveDraftEntry({ draft: quotaDraft });
    // B5: a failed guarded commit MUST NOT report success.
    assert.deepEqual(failedSave, {
      ok: false,
      decision: { kind: "Rejected", code: "local_storage_error" },
    });
    assert.ok(devA.rt.notifications.includes("local_storage_error"));
    assert.equal((await devA.store.listDrafts()).length, 1, "draft preserved when IDB tx aborts before oncomplete");
    assert.equal((await devA.store.readOutbox(50)).length, 0, "outbox untouched on failed tx");

    // Retry after freeing storage -> commits atomically!
    const retryOk = await devA.rt.saveDraftEntry({ draft: quotaDraft });
    assert.equal(retryOk.ok, true);
    assert.equal((await devA.store.listDrafts()).length, 0);

    // 4. HTTP 429 throttling leaves outbox intact & backs off; subsequent retry succeeds cleanly!
    devA.rt.setOnline(true);
    const previousSuccess = (await devA.rt.getDiagnosticsSnapshot()).lastSyncAt;
    assert.ok(previousSuccess, "a completed exchange must record a time");
    h.advanceMs(2000);
    h.setThrottlePush429(true);
    devA.rt.triggerSyncNow();
    await devA.rt.whenIdle();
    assert.equal((await devA.store.readOutbox(50)).length, 1, "HTTP 429 MUST leave outbox completely intact");
    assert.equal(devA.rt.getNextPollDelayMs(), 120_000, "HTTP 429 triggers polling backoff");

    assert.equal((await devA.rt.getDiagnosticsSnapshot()).lastSyncAt, previousSuccess, "429 is not a successful sync");
    h.setThrottlePush429(false);
    devA.rt.triggerSyncNow();
    await devA.rt.whenIdle();
    assert.equal((await devA.store.readOutbox(50)).length, 0, "retry after 429 delivers intact outbox op");

    // 5. A7: Crash mid-pull page (atomic last_seq): seed 105 more entries (total > 100 -> 2 pull pages!)
    devA.rt.setOnline(false);
    for (let i = 0; i < 105; i++) {
      await devA.rt.saveDraftEntry({
        draft: makeDraft(
          h.clientCore,
          {
            schemaVersion: 1,
            entryType: "Code",
            title: `Bulk ${i}`,
            favorite: false,
            code: { code: String(i), notes: "" },
          },
          h.isoNow(),
        ),
      });
    }
    devA.rt.setOnline(true);
    // Push all batches (50 per batch) until outbox drains
    for (let k = 0; k < 4; k++) {
      devA.rt.triggerSyncNow();
      await devA.rt.whenIdle();
    }
    assert.equal((await devA.store.readOutbox(50)).length, 0);

    // Device B crashes while committing pull page 2 (page 1 = 100 rows commits atomically!)
    const previousPull = (await devB.rt.getDiagnosticsSnapshot()).lastSyncAt;
    h.advanceMs(2000);
    devB.store.failPullPageOnCall = 2;
    devB.rt.triggerSyncNow();
    await devB.rt.whenIdle();
    assert.equal((await devB.rt.getDiagnosticsSnapshot()).lastSyncAt, previousPull, "partial pull is not a successful sync");
    const metaAfterCrash = await devB.store.getMeta();
    // Page 1 returns 100 rows ordered by change_seq ASC (entryIds[5] was updated at seq 21, skipping seq 6 -> 100th row is seq 101)
    assert.equal(metaAfterCrash.lastSeq, 101, "page 1 (100 rows) committed atomically at lastSeq=101");
    assert.equal(devB.rt.getState().lastSeq, 101, "in-memory lastSeq rolled back to persisted 101 on page 2 crash");
    assert.equal(devB.rt.searchVault({}).items.length, 100, "exact 100 entries from page 1 present after page 2 crash");
    assert.equal((await devB.rt.getDiagnosticsSnapshot()).lastErrorCode, "PULL_COMMIT_FAILED");

    // Resume after crash -> pulls ONLY remaining page from afterSeq=100 -> all 126 live entries present!
    devB.rt.triggerSyncNow();
    await devB.rt.whenIdle();
    assert.notEqual((await devB.rt.getDiagnosticsSnapshot()).lastSyncAt, previousPull);
    assert.equal(devB.rt.searchVault({}).items.length, 126);
    assert.ok(devB.rt.getState().lastSeq >= 126);
  } finally {
    h.close();
  }
});

test("Slice 1D [A8-A9/A25-A26]: Sign-out drafts-only/outbox-only/cross-tab recheck, A25 reload/dismiss/tx-race & A26 discard", async () => {
  const h = await createMatrixHarness();
  try {
    const devA = await h.bootstrapDevice({ label: "draft-A" });
    const devB = await h.bootstrapDevice({
      label: "draft-B",
      accountId: devA.accountId,
      vaultKeyB64: devA.vaultKeyB64,
    });

    // Create synced entry at seq 1
    const baseEntry: vault_domain_VaultEntryPayload = {
      schemaVersion: 1,
      entryType: "SimpleNote",
      title: "Matrix Note",
      favorite: false,
      simpleNote: { body: "v1 body" },
    };
    const created = await devA.rt.saveDraftEntry({ draft: makeDraft(h.clientCore, baseEntry, h.isoNow()) });
    assert.equal(created.ok, true);
    if (!created.ok) throw new Error("create");
    const entryId = created.entryId;
    devA.rt.triggerSyncNow();
    await devA.rt.whenIdle();
    devB.rt.triggerSyncNow();
    await devB.rt.whenIdle();

    // 1. A9 Sign-out drafts-only -> requiresConfirmation(0, 1) -> cancel preserves draft!
    const d1 = makeDraft(
      h.clientCore,
      { ...baseEntry, simpleNote: { body: "local draft v1" } },
      h.isoNow(),
      { draftId: entryId, targetEntryId: entryId, baseServerVersion: 1 },
    );
    await devA.rt.saveLocalDraft(d1);
    assert.deepEqual(await devA.rt.checkSignOutLive(), {
      requiresConfirmation: true,
      outboxCount: 0,
      draftCount: 1,
    });
    const cancelDraftOnly = await devA.rt.signOutLive(false);
    assert.equal(cancelDraftOnly.state.mode, "Unlocked");
    assert.equal((await devA.store.listDrafts()).length, 1);

    // 2. A9 Cross-tab count recheck: another tab writes an outbox op BEFORE user clicks confirm!
    devA.rt.setOnline(false);
    const otherEntry = await devA.rt.saveDraftEntry({
      draft: makeDraft(
        h.clientCore,
        { schemaVersion: 1, entryType: "Code", title: "Tab2 Entry", favorite: false, code: { code: "7", notes: "" } },
        h.isoNow(),
      ),
    });
    assert.equal(otherEntry.ok, true);
    // Live recheck immediately sees BOTH outbox=1 AND draft=1!
    const rechecked = await devA.rt.checkSignOutLive();
    assert.deepEqual(rechecked, { requiresConfirmation: true, outboxCount: 1, draftCount: 1 });
    // Flush outbox so we also test outbox-only after discarding draft
    devA.rt.setOnline(true);
    devA.rt.triggerSyncNow();
    await devA.rt.whenIdle();

    // 3. A25 Dismiss & Reload paths + IDB-tx-level race!
    // Device B pushes update -> seq 3 -> Device A pulls -> draft d1 is Outdated(1, 3)
    h.advanceMs(3_000);
    const bEdit = makeDraft(
      h.clientCore,
      { ...baseEntry, simpleNote: { body: "deviceB v2 body" } },
      h.isoNow(),
      { draftId: entryId, targetEntryId: entryId, baseServerVersion: 1 },
    );
    await devB.rt.saveDraftEntry({ draft: bEdit });
    devB.rt.triggerSyncNow();
    await devB.rt.whenIdle();
    devA.rt.triggerSyncNow();
    await devA.rt.whenIdle();

    // Dismissing warning (not saving or discarding) keeps draft & still warns on reopen!
    const reopen1 = await devA.rt.openEntryDetail(entryId);
    assert.equal(reopen1?.conflict.kind, "Outdated");
    const reopen2 = await devA.rt.openEntryDetail(entryId);
    assert.equal(reopen2?.conflict.kind, "Outdated", "dismiss leaves draft & warning intact");

    // Atomic IDB-tx race: simulate a pull updating entry changeSeq AFTER planDraftSaveAction but BEFORE commitGuardedLocalSave!
    const curVer = reopen2!.entry.changeSeq;
    devA.store.beforeGuardedSaveHook = async () => {
      await devA.store.inner.commitPullPage(
        [
          {
            entryId,
            opKind: "UpsertEntry",
            isDeleted: false,
            changeSeq: curVer + 1,
            editedAt: h.isoNow(),
            envelope: (await devA.store.getEntry(entryId))!.envelope!,
          },
        ],
        curVer + 1,
      );
    };
    const txRace = await devA.rt.saveDraftEntry({
      draft: d1,
      intent: "ForceOverwriteOutdated",
      acknowledgedServerVersion: curVer,
    });
    assert.equal(txRace.ok, false);
    assert.equal("txConflict" in txRace ? txRace.txConflict : null, "Outdated");
    assert.equal((await devA.store.listDrafts()).length, 1, "draft preserved on IDB-tx A25 race");

    // A25 "Discard my edits and reload" deletes draft & exposes Device B's saved version cleanly!
    await devA.rt.discardDraft(entryId);
    const afterReload = await devA.rt.openEntryDetail(entryId);
    assert.equal(afterReload?.draft, null);
    assert.equal(afterReload?.entry.payload.simpleNote?.body, "deviceB v2 body");

    // 4. A26 Discard path (deleted remotely -> user clicks Discard -> 0 new entries, original tombstoned!)
    const dBeforeDel = makeDraft(
      h.clientCore,
      { ...baseEntry, simpleNote: { body: "discard me after delete" } },
      h.isoNow(),
      { draftId: entryId, targetEntryId: entryId, baseServerVersion: afterReload!.entry.changeSeq },
    );
    await devA.rt.saveLocalDraft(dBeforeDel);
    h.advanceMs(3_000);
    devB.rt.deleteEntry(entryId);
    await devB.rt.whenIdle();
    devB.rt.triggerSyncNow();
    await devB.rt.whenIdle();
    devA.rt.triggerSyncNow();
    await devA.rt.whenIdle();
    assert.deepEqual((await devA.rt.listDraftStatuses())[0]?.conflict, { kind: "Deleted" });

    const countBeforeDiscard = devA.rt.searchVault({}).items.length;
    await devA.rt.discardDraft(entryId);
    assert.equal((await devA.store.listDrafts()).length, 0);
    assert.equal(devA.rt.searchVault({}).items.length, countBeforeDiscard, "A26 Discard creates zero replacement entries");
    assert.equal((await devA.store.getEntry(entryId))?.isDeleted, true);

    // 5. A9 Outbox-only offline sign-out (drafts=0, outbox=1) -> cancel vs discard offline (server intact!)
    devA.rt.setOnline(false);
    await devA.rt.saveDraftEntry({
      draft: makeDraft(
        h.clientCore,
        { schemaVersion: 1, entryType: "Code", title: "Outbox Only", favorite: false, code: { code: "9", notes: "" } },
        h.isoNow(),
      ),
    });
    assert.deepEqual(await devA.rt.checkSignOutLive(), {
      requiresConfirmation: true,
      outboxCount: 1,
      draftCount: 0,
    });
    const discardRes = await devA.rt.signOutLive(true);
    assert.equal(discardRes.state.mode, "SignedOut");
    assert.equal(devA.store.inner.wiped, true);
    // Server vault still untouched on Device B!
    devB.rt.triggerSyncNow();
    await devB.rt.whenIdle();
    assert.equal(devB.rt.searchVault({}).items.length, 1);
  } finally {
    h.close();
  }
});

test("Slice 1D [B6/R4, A18 gen race, A22 cancel/activate bidirectional race & §4 post-TTL D1 resolution]", async () => {
  const h = await createMatrixHarness();
  try {
    // 1. B6 / R4: MIN_SYNC_VERSION = "2" while Device A is v1 -> pauses sync, local edit/draft/export work,
    //    Device B (v2) restores gen 2 -> Device A upgrades to v2 -> checks generation FIRST & wipes stale v1 work!
    const sharedStoreA = new FaultyAccountStore();
    const devA = await h.bootstrapDevice({ label: "v1-phone", store: sharedStoreA, clientSyncVersion: 1 });
    const devB = await h.bootstrapDevice({
      label: "v2-laptop",
      accountId: devA.accountId,
      vaultKeyB64: devA.vaultKeyB64,
      clientSyncVersion: 2,
    });

    await devA.rt.saveDraftEntry({
      draft: makeDraft(
        h.clientCore,
        { schemaVersion: 1, entryType: "Password", title: "Gen1 Entry", favorite: false, password: { username: "a", password: "b", notes: "" } },
        h.isoNow(),
      ),
    });
    devA.rt.triggerSyncNow();
    await devA.rt.whenIdle();
    devB.rt.triggerSyncNow();
    await devB.rt.whenIdle();

    // Bump server MIN_SYNC_VERSION to 2
    h.setMinSyncVersion("2");
    devA.rt.triggerSyncNow();
    await devA.rt.whenIdle();
    assert.equal(devA.rt.getState().syncPausedUpdate, true);
    assert.ok(devA.rt.notifications.includes("update_required_to_sync"));

    // While paused on v1: local editing, drafting, and offline backup export STILL WORK (B6/R4)!
    const v1OfflineSave = await devA.rt.saveDraftEntry({
      draft: makeDraft(
        h.clientCore,
        { schemaVersion: 1, entryType: "SimpleNote", title: "Stale Gen1 Edit", favorite: false, simpleNote: { body: "never replay into gen2" } },
        h.isoNow(),
      ),
    });
    assert.equal(v1OfflineSave.ok, true);
    await devA.rt.saveLocalDraft(
      makeDraft(
        h.clientCore,
        { schemaVersion: 1, entryType: "SimpleNote", title: "Stale Gen1 Draft", favorite: false, simpleNote: { body: "wiped on gen2" } },
        h.isoNow(),
      ),
    );
    const v1Export = devA.rt.exportPlaintextBackup({ freshAuthVerified: true, plaintextWarningAccepted: true });
    assert.equal(v1Export.ok, true, "offline export works while sync paused for update");
    assert.equal((await sharedStoreA.readOutbox(50)).length, 1, "sync did NOT upload while paused");

    // Device B (v2) performs a confirmed restore to generation 2!
    const restB = await devB.rt.runStagedRestore([
      {
        entryId: "22222222-3333-4444-8555-666666666666",
        opKind: "UpsertEntry",
        plaintextJson: JSON.stringify({
          schemaVersion: 1,
          entryType: "Password",
          title: "Gen2 Restored Entry",
          favorite: true,
          password: { username: "g2", password: "p2", notes: "" },
        }),
        editedAt: h.isoNow(),
      },
    ]);
    assert.ok(restB.ticket.opId);
    assert.equal(devB.rt.getState().generation, 2);

    // Simulate app upgrade on Device A (new Runtime with clientSyncVersion = 2 over SAME persisted IndexedDB!)
    const upgradedMeta = await sharedStoreA.getMeta();
    const upgradedOutbox = await sharedStoreA.readOutbox(50);
    assert.equal(upgradedOutbox.length, 1, "outbox preserved through app upgrade");
    assert.equal((await sharedStoreA.listDrafts()).length, 1, "drafts preserved through app upgrade");

    const upgradedRtA = new VaultRuntime({
      core: h.clientCore,
      store: sharedStoreA,
      apiBaseUrl: "https://pwdmngr.test",
      bearerToken: devA.token,
      initialState: {
        ...devA.rt.getState(),
        mode: "Locked",
        clientSyncVersion: 2,
        syncPausedUpdate: false,
        generation: upgradedMeta.generation,
        lastSeq: upgradedMeta.lastSeq,
        outboxCount: upgradedOutbox.length,
        outboxMaxSeq: upgradedOutbox[0].seq,
        activeSyncOpId: null,
      },
      fetchFn: h.fetchFn,
      now: () => h.getNow(),
    });
    upgradedRtA.unlockWithVaultKey(devA.vaultKeyB64);
    await upgradedRtA.hydrateUnlockedCache();
    // On reconnect after upgrade -> checks /api/status FIRST -> sees gen 2 > 1 -> wipes stale gen 1 outbox & drafts!
    upgradedRtA.triggerSyncNow();
    await upgradedRtA.whenIdle();
    assert.equal(upgradedRtA.getState().generation, 2);
    assert.equal((await sharedStoreA.readOutbox(50)).length, 0, "stale gen 1 outbox wiped without replaying!");
    assert.equal((await sharedStoreA.listDrafts()).length, 0, "stale gen 1 drafts wiped!");
    assert.deepEqual(
      upgradedRtA.searchVault({}).items.map((x) => x.title),
      ["Gen2 Restored Entry"],
    );

    // 2. A18 Generation Race: Device A stages for gen 3 while Device B commits gen 3 first -> Device A gets Superseded!
    const valBackup = await devB.rt.validateBackupOffline({ fileJson: v1Export.exported.fileJson });
    assert.equal(valBackup.ok, true);
    if (!valBackup.ok) throw new Error("val failed");

    const genRace = await upgradedRtA.startRestoreFromValidatedBackup({
      backup: valBackup.backup,
      lossWarningAccepted: true,
      pauseBeforeActivateForTest: async () => {
        // Device B wins generation 3 while Device A is mid-staging!
        await devB.rt.runStagedRestore([
          {
            entryId: "33333333-4444-4555-8666-777777777777",
            opKind: "UpsertEntry",
            plaintextJson: JSON.stringify({
              schemaVersion: 1,
              entryType: "Code",
              title: "Gen3 Winner",
              favorite: false,
              code: { code: "333", notes: "" },
            }),
            editedAt: h.isoNow(),
          },
        ]);
      },
    });
    assert.equal(genRace.outcome, "Superseded");
    assert.equal(upgradedRtA.getState().generation, 3);
    assert.equal(upgradedRtA.searchVault({}).items[0]?.title, "Gen3 Winner");

    // 3. A22 Bidirectional Cancel/Activate Race + Delayed Staging Rejection + Post-TTL D1 Resolution!
    // Order A: Cancel via /api/ops/resolve FIRST -> delayed /api/restore/stage & /api/restore/activate BOTH rejected!
    const tResp = await h.fetchFn("https://pwdmngr.test/api/ops/ticket", {
      method: "POST",
      headers: { authorization: `Bearer ${devB.token}`, "content-type": "application/json" },
      body: JSON.stringify({ opKind: "Restore" }),
    });
    const { ticket: cancelTicket, signature: cancelSig } = (await tResp.json()) as {
      ticket: Record<string, unknown>;
      signature: string;
    };
    const resolveFirst = await h.fetchFn("https://pwdmngr.test/api/ops/resolve", {
      method: "POST",
      headers: { authorization: `Bearer ${devB.token}`, "content-type": "application/json" },
      body: JSON.stringify({ ticket: cancelTicket, signature: cancelSig }),
    });
    assert.equal(resolveFirst.status, 200);
    assert.equal(((await resolveFirst.json()) as { outcome: string }).outcome, "DefinitivelyNotCommitted");

    // Delayed stage after cancel -> MUST return 409 OP_ALREADY_FINALIZED and insert 0 staged rows!
    const delayedStage = await h.fetchFn("https://pwdmngr.test/api/restore/stage", {
      method: "POST",
      headers: { authorization: `Bearer ${devB.token}`, "content-type": "application/json" },
      body: JSON.stringify({
        ticket: cancelTicket,
        signature: cancelSig,
        entries: [
          {
            entryId: "44444444-5555-4666-8777-888888888888",
            opKind: "UpsertEntry",
            isDeleted: false,
            editedAt: h.isoNow(),
            envelope: { nonce: bytesToBase64(new Uint8Array(24)), ciphertext: bytesToBase64(new Uint8Array(32)) },
          },
        ],
      }),
    });
    assert.equal(delayedStage.status, 409);

    // Delayed activate after cancel -> MUST return DefinitivelyNotCommitted (already_cancelled)!
    const delayedAct = await h.fetchFn("https://pwdmngr.test/api/restore/activate", {
      method: "POST",
      headers: { authorization: `Bearer ${devB.token}`, "content-type": "application/json" },
      body: JSON.stringify({ ticket: cancelTicket, signature: cancelSig, expectedCount: 1 }),
    });
    assert.equal(((await delayedAct.json()) as { reason: string }).reason, "already_cancelled");

    // Order B + Post-TTL Resolution: activate commits gen 4, then prune operation_outcomes (+35 days!) ->
    // /api/ops/resolve STILL resolves Committed via O(1) accounts.active_restore_op_id!
    const committedRest = await devB.rt.runStagedRestore([
      {
        entryId: "55555555-6666-4777-8888-999999999999",
        opKind: "UpsertEntry",
        plaintextJson: JSON.stringify({
          schemaVersion: 1,
          entryType: "Code",
          title: "Gen4 Post-TTL Check",
          favorite: false,
          code: { code: "444", notes: "" },
        }),
        editedAt: h.isoNow(),
      },
    ]);
    // Advance clock +35 days & delete operation_outcomes rows (simulating 30-day TTL pruning)
    h.advanceMs(35 * 86_400_000);
    await h.db.prepare(`DELETE FROM operation_outcomes`).run();

    const postTtlCommitted = await h.fetchFn("https://pwdmngr.test/api/ops/resolve", {
      method: "POST",
      headers: { authorization: `Bearer ${devB.token}`, "content-type": "application/json" },
      body: JSON.stringify({ ticket: committedRest.ticket, signature: committedRest.signature }),
    });
    assert.deepEqual(await postTtlCommitted.json(), {
      outcome: "Committed",
      newGeneration: 4,
      newPasswordVersion: null,
    });

    // Expired ticket never seen after pruning -> DefinitivelyNotCommitted (expired) or Superseded (gen > baseGen)
    const postTtlOld = await h.fetchFn("https://pwdmngr.test/api/ops/resolve", {
      method: "POST",
      headers: { authorization: `Bearer ${devB.token}`, "content-type": "application/json" },
      body: JSON.stringify({ ticket: cancelTicket, signature: cancelSig }),
    });
    assert.equal(((await postTtlOld.json()) as { outcome: string }).outcome, "Superseded");
  } finally {
    h.close();
  }
});

test("Slice 1D [A20-A21/A27/A28-A37]: Interrupted wipe cleanup, A21 renewed device_auth_id, A27 duplicate notice & exact invite/admin races", async () => {
  const h = await createMatrixHarness("2026-09-01T10:00:00Z");
  try {
    // 1. A27 Duplicate PasswordVersionChanged notice MUST NOT lock or reset newer device-auth enrollment!
    const dev = await h.bootstrapDevice({ label: "a27-dev" });
    dev.rt.completeOnlineReauth({
      newDeviceAuthId: "aaaa0002-0000-4000-8000-000000000002",
      newToken: dev.token,
      newPasswordVersion: 2,
      activeGeneration: 1,
      vaultKeyB64: dev.vaultKeyB64,
    });
    await dev.rt.whenIdle();
    dev.rt.setDeviceAuthEnrolled(true);

    // Delayed duplicate notice for passwordVersion=2 (already authenticated!) -> IGNORED!
    dev.rt.dispatch({
      kind: "StatusCheckResult",
      opId: 99,
      epoch: dev.rt.getState().sessionEpoch,
      snapshot: {
        status: "PasswordVersionChanged",
        activeGeneration: 1,
        headSeq: 0,
        contentRevision: 0,
        passwordVersion: 2,
        minSyncVersion: 1,
        coveredServerSeq: 0,
      },
      networkError: false,
      deviceAuthId: "aaaa0002-0000-4000-8000-000000000002",
    });
    assert.equal(dev.rt.getState().mode, "Unlocked");
    assert.equal(dev.rt.isDeviceAuthEnrolled(), true, "duplicate notice MUST NOT reset newer device-auth enrollment");

    // 2. A21 Renewed device_auth_id MUST ignore delayed DeviceRevoked notice for PRIOR device_auth_id!
    dev.rt.dispatch({
      kind: "StatusCheckResult",
      opId: 100,
      epoch: dev.rt.getState().sessionEpoch,
      snapshot: {
        status: "DeviceRevoked",
        activeGeneration: 1,
        headSeq: 0,
        contentRevision: 0,
        passwordVersion: 2,
        minSyncVersion: 1,
        coveredServerSeq: 0,
      },
      networkError: false,
      deviceAuthId: dev.deviceAuthId, // OLD device_auth_id from before re-auth!
    });
    await dev.rt.whenIdle();
    assert.equal(dev.rt.getState().mode, "Unlocked", "stale DeviceRevoked for old device_auth_id MUST NOT wipe new installation");
    assert.equal(dev.store.inner.wiped, false);

    // 3. A20/A21 Interrupted Wipe Cleanup: storage fails wipe -> stays Wiping & blocks unlock -> retry succeeds!
    dev.store.failNextWipe = true;
    dev.rt.dispatch({
      kind: "StatusCheckResult",
      opId: 101,
      epoch: dev.rt.getState().sessionEpoch,
      snapshot: {
        status: "AccountDeleted",
        activeGeneration: 1,
        headSeq: 0,
        contentRevision: 0,
        passwordVersion: 2,
        minSyncVersion: 1,
        coveredServerSeq: 0,
      },
      networkError: false,
      deviceAuthId: dev.deviceAuthId, // AccountDeleted applies to account_id regardless of device_auth_id!
    });
    await dev.rt.whenIdle();
    assert.equal(dev.rt.getState().mode, "Wiping");
    assert.equal(dev.rt.isUnlockedInMemory(), false);
    assert.equal(dev.rt.isWipeIncomplete(), true);
    // Unlock MUST remain blocked while Wiping!
    dev.rt.unlockWithVaultKey(dev.vaultKeyB64);
    assert.equal(dev.rt.getState().mode, "Wiping");
    assert.equal(dev.rt.isUnlockedInMemory(), false);
    // Retry wipe completes cleanup!
    assert.equal(await dev.rt.retryPendingWipe(), true);
    assert.equal(dev.rt.isWipeIncomplete(), false);
    assert.equal(dev.store.inner.wiped, true);

    // 4. A37 Exact 15-minute admin invite expiry boundary (14m59s valid vs 15m01s expired)
    const inv1 = await issueAdminInvite(h.db, h.getNow());
    h.advanceMs(14 * 60 * 1000 + 59 * 1000);
    const prevOk = await h.fetchFn("https://pwdmngr.test/api/invites/preview", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ token: inv1.token }),
    });
    assert.equal(((await prevOk.json()) as { status: string }).status, "Valid");

    h.advanceMs(2_000); // now 15m01s!
    const expiredReg = await h.registerRealUser(inv1.token, "late_admin", "AdminЁExpire#2026!");
    assert.equal(expiredReg.status, 409);
    assert.equal(expiredReg.body.code, "invite_expired");

    // Register real Admin 1 & Member 1
    const invAdmin1 = await issueAdminInvite(h.db, h.getNow());
    const admin1 = await h.registerRealUser(invAdmin1.token, "admin_one", "Admin1ЁStrong#2026!");
    assert.equal(admin1.status, 201);
    const admin1Token = admin1.body.token as string;

    // 5. A36 Exact 24-hour member invite expiry boundary (23h59m59s valid vs 24h00m01s expired)
    const mInvResp = await h.fetchFn("https://pwdmngr.test/api/admin/invites", {
      method: "POST",
      headers: { authorization: `Bearer ${admin1Token}` },
    });
    const mInv = (await mInvResp.json()) as { token: string };
    h.advanceMs(24 * 60 * 60 * 1000 - 1000); // 23h59m59s
    const mPrevOk = await h.fetchFn("https://pwdmngr.test/api/invites/preview", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ token: mInv.token }),
    });
    assert.equal(((await mPrevOk.json()) as { status: string }).status, "Valid");
    h.advanceMs(2_000); // 24h00m01s
    const mExpReg = await h.registerRealUser(mInv.token, "late_member", "MemberЁExpire#2026!");
    assert.equal(mExpReg.status, 409);
    assert.equal(mExpReg.body.code, "invite_expired");

    // 6. A31/A32/A33 Owner promotion racing deletion & Owner demotion racing invite redemption!
    const invM2 = await (
      await h.fetchFn("https://pwdmngr.test/api/admin/invites", {
        method: "POST",
        headers: { authorization: `Bearer ${admin1Token}` },
      })
    ).json() as { token: string };
    const memberB = await h.registerRealUser(invM2.token, "member_beta", "MemberBЁStrong#2026!");
    assert.equal(memberB.status, 201);

    // Owner promotes Member B to Admin -> Admin 1 attempting API delete of B MUST be rejected (A32)!
    const prom = await promoteMember(h.db, h.workerCore, memberB.accountId, h.getNow());
    assert.equal(prom.ok, true);
    const delPromoted = await h.fetchFn("https://pwdmngr.test/api/admin/members/delete", {
      method: "POST",
      headers: { authorization: `Bearer ${admin1Token}`, "content-type": "application/json" },
      body: JSON.stringify({
        targetAccountId: memberB.accountId,
        targetUsername: "member_beta",
        confirmIrreversible: true,
        adminAuthVerifier: admin1.authVerifier,
      }),
    });
    assert.equal(delPromoted.status, 409);
    assert.equal(((await delPromoted.json()) as { code: string }).code, "cannot_delete_admin_via_api");

    // Admin 1 issues a fresh member invite, then Owner demotes Admin 1 (Member B remains active admin -> A29 OK) ->
    // redeeming Admin 1's unused invite MUST be atomically rejected as CANCELLED (A33)!
    const invBeforeDemote = await (
      await h.fetchFn("https://pwdmngr.test/api/admin/invites", {
        method: "POST",
        headers: { authorization: `Bearer ${admin1Token}` },
      })
    ).json() as { token: string };
    const dem = await demoteAdmin(h.db, h.workerCore, admin1.accountId, h.getNow());
    assert.equal(dem.ok, true);
    const redeemAfterDemote = await h.registerRealUser(
      invBeforeDemote.token,
      "member_gamma",
      "MemberGЁStrong#2026!",
    );
    assert.equal(redeemAfterDemote.status, 409);
    assert.equal(redeemAfterDemote.body.code, "invite_cancelled");
  } finally {
    h.close();
  }
});
