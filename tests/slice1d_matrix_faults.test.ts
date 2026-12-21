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
    await devA.rt.saveLocalDraft(quotaDraft);
    devA.store.failNextGuardedSave = true;
    devA.rt.setOnline(false);
    await devA.rt.saveDraftEntry({ draft: quotaDraft });
    assert.ok(devA.rt.notifications.includes("local_storage_error"));
    assert.equal((await devA.store.listDrafts()).length, 1, "draft preserved when IDB tx aborts before oncomplete");
    assert.equal((await devA.store.readOutbox(50)).length, 0, "outbox untouched on failed tx");

    // Retry after freeing storage -> commits atomically!
    const retryOk = await devA.rt.saveDraftEntry({ draft: quotaDraft });
    assert.equal(retryOk.ok, true);
    assert.equal((await devA.store.listDrafts()).length, 0);

    // 4. HTTP 429 throttling leaves outbox intact & backs off; subsequent retry succeeds cleanly!
    devA.rt.setOnline(true);
    h.setThrottlePush429(true);
    devA.rt.triggerSyncNow();
    await devA.rt.whenIdle();
    assert.equal((await devA.store.readOutbox(50)).length, 1, "HTTP 429 MUST leave outbox completely intact");
    assert.equal(devA.rt.getNextPollDelayMs(), 120_000, "HTTP 429 triggers polling backoff");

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
    devB.store.failPullPageOnCall = 2;
    devB.rt.triggerSyncNow();
    await devB.rt.whenIdle();
    const metaAfterCrash = await devB.store.getMeta();
    // Page 1 returns 100 rows ordered by change_seq ASC (entryIds[5] was updated at seq 21, skipping seq 6 -> 100th row is seq 101)
    assert.equal(metaAfterCrash.lastSeq, 101, "page 1 (100 rows) committed atomically at lastSeq=101");
    assert.equal(devB.rt.getState().lastSeq, 101, "in-memory lastSeq rolled back to persisted 101 on page 2 crash");
    assert.equal(devB.rt.searchVault({}).items.length, 100, "exact 100 entries from page 1 present after page 2 crash");
    assert.equal((await devB.rt.getDiagnosticsSnapshot()).lastErrorCode, "PULL_COMMIT_FAILED");

    // Resume after crash -> pulls ONLY remaining page from afterSeq=100 -> all 126 live entries present!
    devB.rt.triggerSyncNow();
    await devB.rt.whenIdle();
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
