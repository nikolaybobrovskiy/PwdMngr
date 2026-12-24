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
  type ClientState,
  type vault_domain_DraftPayload,
  type vault_domain_VaultEntryPayload,
} from "../generated/ak0/ClientCore/ClientCore.ts";
import { loadWorkerCore } from "../generated/ak0/WorkerCore/WorkerCore.ts";
import { issueAdminInvite } from "../cli/owner_ops.ts";
import { InMemoryAccountStore } from "../web/src/adapters/idb.ts";
import { deriveArgon2idDisposable, type KdfParams } from "../web/src/adapters/kdf.ts";
import { ThemeController } from "../web/src/adapters/theme.ts";
import { I18nController } from "../web/src/i18n/messages.ts";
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

async function createTestHarness(initialNow = "2026-08-01T10:00:00Z") {
  let currentNow = new Date(initialNow);
  const db = new SqliteD1Database(":memory:");
  db.applyMigrationFile(migrationPath);
  const workerCore = await loadWorkerCore(workerWasmBytes);
  const clientCore = await loadClientCore(clientWasmBytes);
  const logs: PrivacySafeLogEntry[] = [];

  const env: WorkerEnv = {
    DB: db,
    TICKET_HMAC_KEY: "slice1c-synthetic-hmac-secret-0123456789",
    MIN_SYNC_VERSION: "1",
    ALLOW_TEST_BOOTSTRAP: "true",
    now: () => currentNow,
    logSink: (entry) => logs.push(entry),
  };
  const handler = createWorkerHandler(async () => workerCore);
  const requests: string[] = [];
  const transport: { intercept?: (route: string, send: () => Promise<Response>) => Promise<Response> } = {};
  const fetchFn: FetchLike = async (input, init) => {
    const req = input instanceof Request ? input : new Request(String(input), init);
    const route = new URL(req.url).pathname;
    requests.push(route);
    const send = () => handler(req, env);
    return transport.intercept ? transport.intercept(route, send) : send();
  };

  async function registerRealAccount(username: string, masterPassword: string, deviceLabel: string) {
    const inv = await issueAdminInvite(db, currentNow);
    const idRes = clientCore.generateNewUuid();
    const saltRes = clientCore.generateNewKdfSalt();
    const vkRes = clientCore.generateNewVaultKey();
    assert.equal(idRes.ok && saltRes.ok && vkRes.ok, true);
    if (!idRes.ok || !saltRes.ok || !vkRes.ok) throw new Error("rng failed");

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
    if (!kek.ok || !verifier.ok) throw new Error("hkdf failed");
    const wrapped = clientCore.wrapAccountVaultKey(kek.value, idRes.value, 1, vkRes.value);
    assert.equal(wrapped.ok, true);
    if (!wrapped.ok) throw new Error("wrap failed");

    const regResp = await fetchFn("https://pwdmngr.test/api/auth/register", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        token: inv.token,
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
    assert.equal(regResp.status, 201);
    const data = (await regResp.json()) as {
      accountId: string;
      deviceAuthId: string;
      token: string;
    };

    const rt = makeRuntime(data.accountId, data.deviceAuthId, data.token, vkRes.value);
    rt.localKdfSaltB64 = saltRes.value;
    rt.localWrappedVaultKey = wrapped.value;
    await rt.hydrateUnlockedCache();
    return {
      rt,
      store: rtStoreMap.get(rt)!,
      accountId: data.accountId,
      deviceAuthId: data.deviceAuthId,
      vaultKeyB64: vkRes.value,
      kdfSaltB64: saltRes.value,
      masterPassword,
    };
  }

  async function loginAdditionalDevice(
    username: string,
    masterPassword: string,
    deviceLabel: string,
  ) {
    const pResp = await fetchFn("https://pwdmngr.test/api/auth/kdf-params", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ username }),
    });
    assert.equal(pResp.status, 200);
    const params = (await pResp.json()) as {
      accountId: string;
      kdfSalt: Base64Bytes;
      kdfMemoryKib: number;
      kdfIterations: number;
      kdfParallelism: number;
      passwordVersion: number;
    };
    const kdf = await deriveArgon2idDisposable(
      kdfWasmBytes,
      masterPassword,
      base64ToBytes(params.kdfSalt),
      {
        memoryKib: params.kdfMemoryKib,
        iterations: params.kdfIterations,
        parallelism: params.kdfParallelism,
      },
    );
    const kdfB64 = bytesToBase64(kdf.key);
    kdf.key.fill(0);
    const kek = clientCore.deriveAccountKek(kdfB64, params.accountId);
    const verifier = clientCore.deriveAccountAuthVerifier(kdfB64, params.accountId);
    assert.equal(kek.ok && verifier.ok, true);
    if (!kek.ok || !verifier.ok) throw new Error("hkdf failed");

    const loginResp = await fetchFn("https://pwdmngr.test/api/auth/login", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        accountId: params.accountId,
        authVerifier: verifier.value,
        deviceLabel,
      }),
    });
    assert.equal(loginResp.status, 200);
    const data = (await loginResp.json()) as {
      accountId: string;
      deviceAuthId: string;
      token: string;
      activeGeneration: number;
      wrappedVaultKey: { nonce: Base64Bytes; ciphertext: Base64Bytes };
    };
    const vkRes = clientCore.unwrapAccountVaultKey(
      kek.value,
      data.accountId,
      params.passwordVersion,
      data.wrappedVaultKey,
    );
    assert.equal(vkRes.ok, true);
    if (!vkRes.ok) throw new Error("unwrap failed");

    const rt = makeRuntime(
      data.accountId,
      data.deviceAuthId,
      data.token,
      vkRes.value,
      data.activeGeneration,
    );
    rt.localKdfSaltB64 = params.kdfSalt;
    rt.localWrappedVaultKey = data.wrappedVaultKey;
    await rt.hydrateUnlockedCache();
    return {
      rt,
      store: rtStoreMap.get(rt)!,
      accountId: data.accountId,
      deviceAuthId: data.deviceAuthId,
      vaultKeyB64: vkRes.value,
      kdfSaltB64: params.kdfSalt,
    };
  }

  const rtStoreMap = new WeakMap<VaultRuntime, InMemoryAccountStore>();
  const restart = new WeakMap<VaultRuntime, () => Promise<VaultRuntime>>();
  function makeRuntime(
    accountId: string,
    deviceAuthId: string,
    token: string,
    vk: Base64Bytes,
    generation = 1,
  ): VaultRuntime {
    const store = new InMemoryAccountStore();
    const initialState: ClientState = {
      accountId,
      deviceAuthId,
      mode: "Locked",
      sessionEpoch: 1,
      generation,
      lastSeq: 0,
      latestSavedServerSeq: 0,
      passwordVersion: 1,
      clientSyncVersion: 1,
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
    const rt = new VaultRuntime({
      core: clientCore,
      store,
      apiBaseUrl: "https://pwdmngr.test",
      bearerToken: token,
      initialState,
      fetchFn,
      now: () => currentNow,
    });
    rtStoreMap.set(rt, store);
    restart.set(rt, async () => {
      rt.lock();
      await rt.whenIdle();
      const meta = await store.getMeta();
      const outbox = await store.readOutbox(100);
      const next = new VaultRuntime({
        core: clientCore, store, apiBaseUrl: "https://pwdmngr.test", bearerToken: token,
        fetchFn, now: () => currentNow, initialPendingSignature: meta.pendingOp?.signature,
        initialState: {
          ...initialState, mode: meta.mode === "Unlocked" ? "Locked" : meta.mode,
          pendingOp: meta.pendingOp?.ticket ?? null, generation: meta.generation,
          lastSeq: meta.lastSeq, latestSavedServerSeq: meta.latestSavedServerSeq,
          outboxCount: outbox.length, outboxMaxSeq: outbox.at(-1)?.seq ?? 0,
        },
      });
      next.localKdfSaltB64 = rt.localKdfSaltB64;
      next.localWrappedVaultKey = rt.localWrappedVaultKey;
      next.localKdfParams = FAST_KDF;
      next.setOnline(false);
      assert.equal(next.getState().mode, "Locked");
      next.unlockWithVaultKey(vk);
      await next.hydrateUnlockedCache();
      return next;
    });
    rt.unlockWithVaultKey(vk);
    return rt;
  }

  return {
    db,
    clientCore,
    logs,
    requests, transport, restart: (rt: VaultRuntime) => restart.get(rt)!(),
    registerRealAccount,
    loginAdditionalDevice,
    advanceDays(days: number) {
      currentNow = new Date(currentNow.getTime() + days * 86_400_000);
    },
    advanceMs(ms: number) {
      currentNow = new Date(currentNow.getTime() + ms);
    },
    isoNow() {
      return currentNow.toISOString().replace(/\.\d{3}Z$/, "Z");
    },
    close() {
      db.close();
    },
  };
}

test("B23: failed confirmation preserves the previous date and retries only the frozen export", async () => {
  const h = await createTestHarness();
  try {
    const { rt, store } = await h.registerRealAccount("backup_retry", "TestBackupЁPass#2026!", "test");
    rt.setOnline(false);
    const create = () => rt.exportPlaintextBackup({ freshAuthVerified: true, plaintextWarningAccepted: true });
    assert.ok(create().ok);
    assert.ok((await rt.confirmSavedBackupExport()).ok);
    h.advanceDays(7);
    assert.ok((await rt.saveBank({ name: "One", archived: false })).ok);
    const previous = rt.getBackupMeta();
    const file = create();
    const pending = rt.getPendingExportConfirmation();
    if (!file.ok || !pending) throw new Error("expected pending export");
    assert.deepEqual(rt.getBackupMeta(), previous);
    assert.ok((await rt.saveBank({ name: "Two", archived: false })).ok);
    const update = store.updateBackupReminderMeta.bind(store);
    store.updateBackupReminderMeta = async () => { throw new Error("storage full"); };
    assert.deepEqual(await rt.confirmSavedBackupExport(), { ok: false, code: "local_storage_error" });
    assert.deepEqual(rt.getPendingExportConfirmation(), pending);
    assert.deepEqual(rt.getBackupMeta(), previous);
    assert.deepEqual(await store.getBackupReminderMeta(), previous);
    store.updateBackupReminderMeta = update;
    h.advanceMs(2000);
    const confirmations = await Promise.all([rt.confirmSavedBackupExport(), rt.confirmSavedBackupExport()]);
    assert.equal(confirmations.filter(r => r.ok).length, 1);
    assert.equal(rt.getPendingExportConfirmation(), null);
    assert.equal(rt.getBackupMeta().lastConfirmedBackupAt, h.isoNow());
    assert.equal(rt.getBackupMeta().lastConfirmedBackupCreatedAt, file.exported.createdAt);
    assert.deepEqual(rt.getBackupMeta().localConfirmedExport, file.exported.watermark);
    assert.equal(rt.isBackupCovered(), false);
    assert.equal((await rt.confirmSavedBackupExport(pending)).ok, false);
    assert.ok(create().ok);
    assert.equal((await rt.confirmSavedBackupExport(pending)).ok, false);
    rt.lock();
    assert.equal((await rt.confirmSavedBackupExport()).ok, false);
  } finally { h.close(); }
});

test("B23: snooze and offline confirmation survive restart; sync retries frozen coverage, not newer edits", async () => {
  const h = await createTestHarness();
  try {
    const a = await h.registerRealAccount("backup_offline", "TestBackupЁPass#2026!", "A");
    const b = await h.loginAdditionalDevice("backup_offline", a.masterPassword, "B");
    assert.ok((await a.rt.saveBank({ name: "One", archived: false })).ok);
    a.rt.triggerSyncNow();
    await a.rt.whenIdle();
    b.rt.triggerSyncNow();
    await b.rt.whenIdle();
    h.advanceDays(7);
    assert.equal(b.rt.evaluateBackupReminder().showReminder, true, "first saved record on another device");
    await b.rt.snoozeBackupReminder();
    const phone = await h.restart(b.rt);
    assert.equal(phone.evaluateBackupReminder().reason, "snoozed");
    h.advanceDays(7);
    assert.equal(phone.evaluateBackupReminder().showReminder, true);
    a.rt.setOnline(false);
    assert.ok(a.rt.exportPlaintextBackup({ freshAuthVerified: true, plaintextWarningAccepted: true }).ok);
    const created = h.isoNow();
    h.advanceMs(1000);
    assert.ok((await a.rt.confirmSavedBackupExport()).ok);
    const confirmed = h.isoNow();
    const laptop = await h.restart(a.rt);
    assert.equal(laptop.isBackupCovered(), true);
    assert.ok((await laptop.saveBank({ name: "Two", archived: false })).ok);
    assert.equal(laptop.isBackupCovered(), false);
    let attempts = 0;
    h.transport.intercept = async (route, send) => {
      if (route === "/api/backup/coverage" && ++attempts === 1) throw new Error("offline");
      return send();
    };
    laptop.setOnline(true);
    await laptop.syncBackupMetaFromServer();
    assert.equal(laptop.getBackupMeta().lastConfirmedBackupAt, confirmed);
    laptop.triggerSyncNow();
    await laptop.whenIdle();
    await laptop.syncBackupMetaFromServer();
    assert.equal(attempts, 2);
    let extraReads = 0;
    h.transport.intercept = async (route, send) => {
      if (route === "/api/backup/meta") extraReads++;
      return send();
    };
    phone.setOnline(true);
    phone.triggerSyncNow();
    await phone.whenIdle();
    assert.equal(phone.getBackupMeta().lastConfirmedBackupAt, confirmed,
      "ordinary sync must refresh backup dates without opening diagnostics");
    assert.equal(extraReads, 0, "status already has all the metadata needed for reminders");
    await phone.syncBackupMetaFromServer();
    assert.equal(phone.getBackupMeta().lastConfirmedBackupAt, confirmed);
    assert.equal(phone.getBackupMeta().lastConfirmedBackupCreatedAt, created);
    assert.equal(phone.getState().serverCoveredSeq, 1);
    assert.equal(phone.isBackupCovered(), false);
  } finally { h.close(); }
});

async function restoreSetup(h: Awaited<ReturnType<typeof createTestHarness>>) {
  const dev = await h.registerRealAccount("restore_test", "ExampleЁRestore#2026!", "sample");
  const { rt } = dev;
  rt.localKdfParams = FAST_KDF;
  rt.setOnline(false);
  const file = await rt.validateBackupOffline({ fileJson: JSON.stringify({
    app: "PwdMngr", formatVersion: 1, encrypted: false, createdAt: "2026-03-01T10:00:00Z", banks: [],
    entries: [{ entryId: "11111111-2222-4333-8444-555555555555", editedAt: h.isoNow(),
      payload: { schemaVersion: 1, entryType: "SimpleNote", title: "Replacement", favorite: false, simpleNote: { body: "sample" } } }],
  }) });
  if (!file.ok) throw new Error(file.code);
  const draft = makeDraft(h.clientCore, { schemaVersion: 1, entryType: "Code", title: "Pending", favorite: false,
    code: { code: "sample", notes: "" } }, h.isoNow());
  assert.ok((await rt.saveDraftEntry({ draft })).ok);
  const unsaved = makeDraft(h.clientCore, draft.entry, h.isoNow());
  assert.ok((await rt.saveLocalDraft(unsaved)).ok);
  rt.setOnline(true);
  h.requests.length = 0;
  return { ...dev, unsaved, options: { backup: file.backup, lossWarningAccepted: true,
    currentPassword: dev.masterPassword, kdfWasmSource: kdfWasmBytes } };
}

test("Restore replaces the tags together with the entries that use them", async () => {
  const h = await createTestHarness();
  try {
    const { rt, options } = await restoreSetup(h);
    const old = await rt.saveTag({ name: "Before" });
    const tagId = "22222222-2222-4333-8444-555555555555";
    const entries = options.backup.entries.map(e => ({ ...e, payload: { ...e.payload, tagIds: [tagId] } }));
    const file = { app: "PwdMngr", formatVersion: 1, encrypted: false, createdAt: "2026-03-01T10:00:00Z", banks: [],
      tags: [{ tagId, name: "Restored", editedAt: h.isoNow() }], entries };
    const valid = await rt.validateBackupOffline({ fileJson: JSON.stringify(file) });
    if (!valid.ok) throw new Error(valid.code);
    const twice = await rt.validateBackupOffline({ fileJson: JSON.stringify({ ...file, tags: [file.tags[0], file.tags[0]] }) });
    assert.deepEqual(twice, { ok: false, code: "duplicate_tag_id" });
    await rt.whenIdle();
    const res = await rt.startRestoreFromValidatedBackup({ ...options, backup: valid.backup });
    assert.equal(res.outcome, "Committed");
    await rt.whenIdle();
    assert.ok(old.ok);
    assert.deepEqual(rt.listTags(), [{ tagId, name: "Restored", count: 1 }]);
    assert.equal(rt.searchVault({ tagFilter: [tagId] }).items[0]?.title, "Replacement");
  } finally { h.close(); }
});

for (const interruption of ["ticket", "stage", "activate", "reply"]) {
  test(`B24: real transport interruption at ${interruption} preserves local work until resolution, never resubmits`, async () => {
    const h = await createTestHarness();
    try {
      const { rt, store, unsaved, options } = await restoreSetup(h);
      const old = await store.countLocalWork();
      assert.deepEqual(old, { outboxCount: 1, draftCount: 1 });
      h.transport.intercept = async (route, send) => {
        if (route.endsWith(`/${interruption}`)) throw new Error("offline");
        const reply = await send();
        if (interruption === "reply" && route.endsWith("/activate")) {
          assert.equal(reply.status, 200);
          throw new Error("lost reply");
        }
        return reply;
      };
      const res = await rt.startRestoreFromValidatedBackup(options);
      assert.deepEqual(await store.countLocalWork(), old);
      if (interruption === "ticket") {
        assert.equal(res.outcome, "Rejected");
        assert.equal(rt.getState().mode, "Unlocked");
        assert.equal((await store.getMeta()).pendingOp, null);
        assert.deepEqual(h.requests, ["/api/ops/ticket"]);
        return;
      }
      assert.equal(res.outcome, "StillUnknown");
      assert.equal(rt.getState().mode, "RestoreReadOnly");
      assert.equal((await rt.reconfirmRestoreAfterRevisionChange({ ...options, currentContentRevision: 1 })).outcome, "Rejected");
      const pendingId = rt.getState().pendingOp?.opId;
      assert.ok(pendingId);
      const submittedAt = h.isoNow();
      h.advanceMs(30_000);
      const restarted = await h.restart(rt);
      assert.equal(restarted.getState().mode, "RestoreReadOnly");
      assert.equal(restarted.getState().pendingOp?.opId, pendingId);
      assert.equal(restarted.searchVault({}).items[0]?.title, "Pending");
      assert.ok(restarted.exportPlaintextBackup({ freshAuthVerified: true, plaintextWarningAccepted: true }).ok);
      assert.equal((await restarted.saveLocalDraft(unsaved)).ok, false);
      await restarted.discardDraft(unsaved.draftId);
      assert.equal((await restarted.saveDraftEntry({ draft: unsaved })).ok, false);
      assert.equal((await restarted.startRestoreFromValidatedBackup(options)).outcome, "Rejected");
      assert.deepEqual(await store.countLocalWork(), old);
      h.requests.length = 0;
      restarted.setOnline(true);
      h.transport.intercept = async (route, send) => route.endsWith("/resolve") ? Promise.reject(new Error("offline")) : send();
      restarted.triggerSync();
      await restarted.whenIdle();
      assert.equal(restarted.getState().mode, "RestoreReadOnly");
      assert.deepEqual(await store.countLocalWork(), old);
      h.transport.intercept = undefined;
      restarted.triggerSync();
      await restarted.whenIdle();
      assert.equal(restarted.getState().mode, "Unlocked");
      assert.equal((await store.getMeta()).pendingOp, null);
      assert.equal(h.requests.some(url => url.includes("/restore/") || url.endsWith("/push")), false);
      if (interruption === "reply") {
        assert.equal(restarted.getState().generation, 2);
        assert.equal(restarted.searchVault({}).items[0]?.title, "Replacement");
        assert.equal(restarted.getBackupMeta().lastRestoreSourceCreatedAt, options.backup.createdAt);
        assert.equal(restarted.getBackupMeta().lastRestoreAt, submittedAt, "use actual commit time, not the later reconnect time");
        assert.ok(restarted.isBackupCovered());
        assert.equal(restarted.getPendingExportConfirmation(), null);
        assert.deepEqual(await store.countLocalWork(), { outboxCount: 0, draftCount: 0 });
      } else {
        assert.equal(restarted.getState().generation, 1);
        assert.deepEqual(await store.countLocalWork(), old);
        assert.ok(restarted.notifications.includes("restore_cancelled"));
      }
    } finally { h.close(); }
  });
}

test("B24: polling cannot cancel staging; stale lock cannot activate; resolve only after interruption", async () => {
  const h = await createTestHarness();
  try {
    const { rt, store, options, vaultKeyB64 } = await restoreSetup(h);
    const answer = await rt.startRestoreFromValidatedBackup({ ...options, currentKdfParams: FAST_KDF,
      pauseBeforeActivateForTest: async () => {
        rt.pollTick();
        await rt.whenIdle();
        assert.equal(h.requests.includes("/api/ops/resolve"), false);
        rt.lock();
      },
    });
    assert.equal(answer.outcome, "StillUnknown");
    assert.equal(rt.getState().mode, "Locked");
    assert.equal(h.requests.includes("/api/restore/activate"), false);
    assert.deepEqual(await store.countLocalWork(), { outboxCount: 1, draftCount: 1 });
    rt.unlockWithVaultKey(vaultKeyB64);
    await rt.hydrateUnlockedCache();
    assert.equal(rt.getState().mode, "RestoreReadOnly");
    rt.pollTick();
    await rt.whenIdle();
    assert.equal(rt.getState().mode, "Unlocked");
  } finally { h.close(); }
});

test("B24: failed ticket persistence refuses staging and leaves no pending replacement", async () => {
  const h = await createTestHarness();
  try {
    const { rt, store, options } = await restoreSetup(h);
    const write = store.persistPendingOp.bind(store);
    store.persistPendingOp = async (op, mode) => {
      if (op) throw new Error("local write refused");
      return write(op, mode);
    };
    assert.deepEqual(await rt.startRestoreFromValidatedBackup(options), { outcome: "Rejected", code: "local_storage_error" });
    assert.deepEqual(h.requests, ["/api/ops/ticket"]);
    assert.equal(rt.getState().mode, "Unlocked");
    assert.equal(rt.getState().pendingOp ?? null, null);
    assert.deepEqual(await store.countLocalWork(), { outboxCount: 1, draftCount: 1 });
  } finally { h.close(); }
});

test("B24: a server commit with interrupted pull is not local success; retry downloads without reactivation", async () => {
  const h = await createTestHarness();
  try {
    const { rt, store, options } = await restoreSetup(h);
    h.transport.intercept = async (route, send) => {
      if (route === "/api/sync/changes") throw new Error("offline");
      return send();
    };
    const result = await rt.startRestoreFromValidatedBackup(options);
    assert.deepEqual(result, { outcome: "Committed", newGeneration: 2, localLoadPending: true });
    assert.equal((await store.getMeta()).generation, 2);
    assert.equal(rt.isBackupCovered(), false);
    const next = await h.restart(rt);
    assert.equal(next.isBackupCovered(), false);
    assert.equal(next.exportPlaintextBackup({ freshAuthVerified: true, plaintextWarningAccepted: true }).ok, false);
    assert.equal((await next.saveBank({ name: "Blocked", archived: false })).ok, false);
    h.transport.intercept = undefined;
    next.setOnline(true);
    next.triggerSyncNow();
    await next.whenIdle();
    assert.equal(h.requests.filter(path => path.endsWith("/activate")).length, 1);
    assert.equal(next.searchVault({}).items[0]?.title, "Replacement");
    assert.equal(next.isBackupCovered(), true);
    assert.ok(next.exportPlaintextBackup({ freshAuthVerified: true, plaintextWarningAccepted: true }).ok);
  } finally { h.close(); }
});

test("B23: an older encrypted export cannot supersede a later file; lock fences validation and confirmation", async () => {
  const h = await createTestHarness();
  try {
    const { rt, store, vaultKeyB64 } = await restoreSetup(h);
    rt.setOnline(false);
    const encrypted = () => rt.exportEncryptedBackup({ freshAuthVerified: true, filePassword: "FileBackupЁPass#2026!",
      confirmFilePassword: "FileBackupЁPass#2026!", kdfWasmSource: kdfWasmBytes, kdfParams: FAST_KDF });
    const earlier = encrypted();
    const latest = rt.exportPlaintextBackup({ freshAuthVerified: true, plaintextWarningAccepted: true });
    assert.ok(latest.ok);
    const snapshot = rt.getPendingExportConfirmation();
    assert.equal((await earlier).ok, false);
    assert.equal(rt.getPendingExportConfirmation(), snapshot);
    const file = await encrypted();
    if (!file.ok) throw new Error(file.code);
    const checking = rt.validateBackupOffline({ fileJson: file.exported.fileJson,
      filePassword: "FileBackupЁPass#2026!", kdfWasmSource: kdfWasmBytes });
    const writing = rt.confirmSavedBackupExport();
    rt.lock();
    rt.unlockWithVaultKey(vaultKeyB64);
    assert.equal((await checking).ok, false);
    assert.equal((await writing).ok, false);
    assert.equal((await store.getBackupReminderMeta()).lastConfirmedBackupAt, null);
    assert.equal(rt.getPendingExportConfirmation(), null);
    assert.deepEqual(h.requests, []);
  } finally { h.close(); }
});

test("B24: locked unresolved status never grants read-only access without unlock", async () => {
  const h = await createTestHarness();
  try {
    const { rt, options, vaultKeyB64 } = await restoreSetup(h);
    const outcome = await rt.startRestoreFromValidatedBackup({ ...options, faults: { dropBeforeActivate: true } });
    assert.equal(outcome.outcome, "StillUnknown");
    rt.lock();
    h.transport.intercept = async (route, send) => route.endsWith("/resolve") ? Promise.reject(new Error("offline")) : send();
    rt.triggerSync();
    await rt.whenIdle();
    assert.equal(rt.getState().mode, "Locked");
    assert.equal(rt.isUnlockedInMemory(), false);
    rt.unlockWithVaultKey(vaultKeyB64);
    assert.equal(rt.isUnlockedInMemory(), true);
    assert.equal(rt.getState().mode, "RestoreReadOnly");
  } finally { h.close(); }
});

test("B24: local replacement failure retains the signed ticket, never mixes two generations", async () => {
  const h = await createTestHarness();
  try {
    const { rt, store, options } = await restoreSetup(h);
    const replace = store.wipePriorGeneration.bind(store);
    store.wipePriorGeneration = async () => { throw new Error("local storage refused"); };
    const result = await rt.startRestoreFromValidatedBackup(options);
    assert.deepEqual(result, { outcome: "Committed", newGeneration: 2, localLoadPending: true });
    await rt.whenIdle();
    assert.equal((await store.getMeta()).pendingOp?.ticket.opKind, "Restore");
    assert.equal((await store.getMeta()).generation, 1);
    assert.deepEqual(await store.countLocalWork(), { outboxCount: 1, draftCount: 1 });
    assert.equal(h.requests.includes("/api/sync/changes"), false);
    store.wipePriorGeneration = replace;
    const next = await h.restart(rt);
    next.setOnline(true);
    next.triggerSync();
    await next.whenIdle();
    assert.equal(next.getState().generation, 2);
    assert.equal(next.searchVault({}).items[0]?.title, "Replacement");
  } finally { h.close(); }
});

function makeDraft(
  core: ClientCore,
  entry: vault_domain_VaultEntryPayload,
  nowUtc: string,
): vault_domain_DraftPayload {
  const idRes = core.generateNewUuid();
  assert.equal(idRes.ok, true);
  if (!idRes.ok) throw new Error("uuid failed");
  return {
    draftId: idRes.value,
    targetEntryId: null,
    baseServerVersion: 0,
    updatedAt: nowUtc,
    entry,
  };
}

test("Slice 1C: Encrypted & plaintext backup export (A12/A13/A41), offline validation, tamper/wrong-pw & B6 legacy/future versions", async () => {
  const h = await createTestHarness("2026-08-01T10:00:00Z");
  try {
    const dev = await h.registerRealAccount("member_backup_1", "MasterЁBackup#2026!", "laptop");
    dev.rt.setOnline(false);

    // Seed active bank + archived bank + linked card + website login + unfinished local draft!
    const activeBank = await dev.rt.saveBank({ name: "Сбер Ёлка", archived: false });
    const archivedBank = await dev.rt.saveBank({ name: "Old Archived Bank", archived: true });
    assert.equal(activeBank.ok && archivedBank.ok, true);
    if (!activeBank.ok || !archivedBank.ok) throw new Error("bank failed");

    // Link a card while archived bank is temporarily active, then re-archive it (A16)
    await dev.rt.saveBank({ bankId: archivedBank.bankId, name: "Old Archived Bank", archived: false });
    const cardSave = await dev.rt.saveDraftEntry({
      draft: makeDraft(
        h.clientCore,
        {
          schemaVersion: 1,
          entryType: "PaymentCard",
          title: "Legacy Bank Card",
          favorite: true,
          card: {
            bankId: archivedBank.bankId,
            cardholder: "SYNTHETIC USER",
            cardNumber: "4000 1111 2222 7777",
            expiration: "10/30",
            cvv: "123",
            pin: "4567",
            notes: "",
          },
        },
        h.isoNow(),
      ),
    });
    assert.equal(cardSave.ok, true);
    await dev.rt.saveBank({ bankId: archivedBank.bankId, name: "Old Archived Bank", archived: true });

    const loginSave = await dev.rt.saveDraftEntry({
      draft: makeDraft(
        h.clientCore,
        {
          schemaVersion: 1,
          entryType: "WebsiteLogin",
          title: "Unsynced Offline Login",
          favorite: false,
          website: {
            url: "https://offline.example.org",
            username: "synth",
            email: "",
            password: "EntryPassword#88",
            notes: "",
          },
        },
        h.isoNow(),
      ),
    });
    assert.equal(loginSave.ok, true);

    // Add an unfinished draft that MUST NEVER be exported!
    const unfinishedDraft = makeDraft(
      h.clientCore,
      {
        schemaVersion: 1,
        entryType: "SimpleNote",
        title: "UNFINISHED_DRAFT_MUST_NOT_EXPORT",
        favorite: false,
        simpleNote: { body: "draft secret body" },
      },
      h.isoNow(),
    );
    await dev.rt.saveLocalDraft(unfinishedDraft);

    // 1. A13 fresh offline master-password verification (wrong fails, right passes offline!)
    assert.equal(
      await dev.rt.verifyFreshMasterPasswordOffline({
        password: "WrongMasterPassword#1!",
        kdfWasmSource: kdfWasmBytes,
        kdfParams: FAST_KDF,
      }),
      false,
    );
    assert.equal(
      await dev.rt.verifyFreshMasterPasswordOffline({
        password: dev.masterPassword,
        kdfWasmSource: kdfWasmBytes,
        kdfParams: FAST_KDF,
      }),
      true,
    );

    // Unverified export MUST fail and emit no file (A13)
    assert.deepEqual(
      dev.rt.exportPlaintextBackup({ freshAuthVerified: false, plaintextWarningAccepted: true }),
      { ok: false, code: "fresh_auth_required" },
    );
    assert.deepEqual(
      dev.rt.exportPlaintextBackup({ freshAuthVerified: true, plaintextWarningAccepted: false }),
      { ok: false, code: "plaintext_warning_required" },
    );

    // 2. Plaintext v1 export (offline, includes unsynced entries + active & archived banks, excludes drafts & credentials)
    const plainExp = dev.rt.exportPlaintextBackup({
      freshAuthVerified: true,
      plaintextWarningAccepted: true,
    });
    assert.equal(plainExp.ok, true);
    if (!plainExp.ok) throw new Error("plain export failed");
    assert.equal(plainExp.exported.entryCount, 2);
    assert.equal(plainExp.exported.bankCount, 2);
    assert.equal(plainExp.exported.fileJson.includes("UNFINISHED_DRAFT_MUST_NOT_EXPORT"), false);
    assert.equal(plainExp.exported.fileJson.includes(dev.accountId), false, "backup must not contain accountId");
    assert.equal(plainExp.exported.fileJson.includes(dev.masterPassword), false);

    // Offline validate plaintext backup (never mutates vault)
    const plainVal = await dev.rt.validateBackupOffline({ fileJson: plainExp.exported.fileJson });
    assert.equal(plainVal.ok, true);
    if (!plainVal.ok) throw new Error("plain validate failed");
    assert.equal(plainVal.backup.formatVersion, 1);
    assert.equal(plainVal.backup.encrypted, false);
    assert.equal(plainVal.backup.entryCount, 2);
    assert.equal(plainVal.backup.bankCount, 2);
    assert.equal(plainVal.backup.archivedBankCount, 1);

    // 3. A41 Encrypted v1 export: reject mismatch / weak / blocklisted; accept strong EN/RU file password
    assert.deepEqual(
      await dev.rt.exportEncryptedBackup({
        freshAuthVerified: true,
        filePassword: "FileBackupЁPass#2026!",
        confirmFilePassword: "DifferentЁPass#2026!",
        kdfWasmSource: kdfWasmBytes,
        kdfParams: FAST_KDF,
      }),
      { ok: false, code: "passwords_do_not_match" },
    );
    assert.deepEqual(
      await dev.rt.exportEncryptedBackup({
        freshAuthVerified: true,
        filePassword: "short1!",
        confirmFilePassword: "short1!",
        kdfWasmSource: kdfWasmBytes,
        kdfParams: FAST_KDF,
      }),
      { ok: false, code: "password_policy_failed" },
    );
    const encExp = await dev.rt.exportEncryptedBackup({
      freshAuthVerified: true,
      filePassword: "ФайлЁРезерв#2026₽",
      confirmFilePassword: "ФайлЁРезерв#2026₽",
      kdfWasmSource: kdfWasmBytes,
      kdfParams: FAST_KDF,
    });
    assert.equal(encExp.ok, true);
    if (!encExp.ok) throw new Error("enc export failed");
    assert.equal(encExp.exported.fileJson.includes("EntryPassword#88"), false, "ciphertext must hide plaintext secrets");

    // Wrong backup password -> rejected BEFORE returning creation date / entry count!
    assert.deepEqual(
      await dev.rt.validateBackupOffline({
        fileJson: encExp.exported.fileJson,
        filePassword: "WrongBackupPassword#99!",
        kdfWasmSource: kdfWasmBytes,
      }),
      { ok: false, code: "wrong_backup_password_or_corrupt" },
    );

    // Tampered outer createdAt header -> caught by AEAD AAD!
    const parsedEnc = JSON.parse(encExp.exported.fileJson) as Record<string, unknown>;
    const tamperedHeader = JSON.stringify({ ...parsedEnc, createdAt: "2026-08-02T10:00:00Z" });
    assert.deepEqual(
      await dev.rt.validateBackupOffline({
        fileJson: tamperedHeader,
        filePassword: "ФайлЁРезерв#2026₽",
        kdfWasmSource: kdfWasmBytes,
      }),
      { ok: false, code: "wrong_backup_password_or_corrupt" },
    );

    // Correct backup password -> validated cleanly offline!
    const encVal = await dev.rt.validateBackupOffline({
      fileJson: encExp.exported.fileJson,
      filePassword: "ФайлЁРезерв#2026₽",
      kdfWasmSource: kdfWasmBytes,
    });
    assert.equal(encVal.ok, true);
    if (!encVal.ok) throw new Error("enc validate failed");
    assert.equal(encVal.backup.encrypted, true);
    assert.equal(encVal.backup.entryCount, 2);
    assert.equal(encVal.backup.archivedBankCount, 1);

    // 4. A41 legacy weak password honored on import without enforcing newer A41 creation rules
    const legacySalt = h.clientCore.generateNewKdfSalt();
    assert.equal(legacySalt.ok, true);
    if (!legacySalt.ok) throw new Error("salt failed");
    const legacyKdf = await deriveArgon2idDisposable(
      kdfWasmBytes,
      "oldweak", // intentionally violates A40/A41 creation rules!
      base64ToBytes(legacySalt.value),
      FAST_KDF,
    );
    const legacyEnc = h.clientCore.exportVaultBackupEncrypted(
      [],
      [],
      [],
      1,
      0,
      0,
      h.isoNow(),
      bytesToBase64(legacyKdf.key),
      legacySalt.value,
      FAST_KDF.memoryKib,
      FAST_KDF.iterations,
      FAST_KDF.parallelism,
    );
    legacyKdf.key.fill(0);
    assert.equal(legacyEnc.ok, true);
    if (!legacyEnc.ok) throw new Error("legacy seal failed");
    const legacyEncVal = await dev.rt.validateBackupOffline({
      fileJson: legacyEnc.value.fileJson,
      filePassword: "oldweak",
      kdfWasmSource: kdfWasmBytes,
    });
    assert.equal(legacyEncVal.ok, true, "import MUST honor legacy weak backup passwords (A41)");

    // 5. B6 Future format version rejected; Legacy v0 plaintext format migrated cleanly!
    const futureJson = JSON.stringify({
      app: "PwdMngr",
      formatVersion: 2,
      encrypted: false,
      createdAt: "2026-08-01T10:00:00Z",
      banks: [],
      entries: [],
    });
    assert.deepEqual(await dev.rt.validateBackupOffline({ fileJson: futureJson }), {
      ok: false,
      code: "unsupported_future_version",
    });

    const legacyV0Json = JSON.stringify({
      app: "PwdMngr",
      formatVersion: 0,
      createdAt: "2025-12-01T00:00:00Z",
      banks: [{ bankId: activeBank.bankId, name: "Legacy V0 Bank", archived: false }],
      entries: [
        {
          entryId: "11111111-2222-4333-8444-555555555555",
          editedAt: "2025-12-01T00:00:00Z",
          payload: {
            schemaVersion: 1,
            entryType: "SimpleNote",
            title: "V0 Note",
            favorite: false,
            simpleNote: { body: "from v0" },
          },
        },
      ],
    });
    const v0Val = await dev.rt.validateBackupOffline({ fileJson: legacyV0Json });
    assert.equal(v0Val.ok, true, "B6 legacy v0 backup must import cleanly");
    if (!v0Val.ok) throw new Error("v0 failed");
    assert.equal(v0Val.backup.formatVersion, 0);
    assert.equal(v0Val.backup.entryCount, 1);
    assert.equal(v0Val.backup.bankCount, 1);

    // 6. Structural checks: dangling bank reference, corrupt JSON, duplicate entryId
    const danglingJson = JSON.stringify({
      app: "PwdMngr",
      formatVersion: 1,
      encrypted: false,
      createdAt: "2026-08-01T10:00:00Z",
      banks: [],
      entries: [
        {
          entryId: "11111111-2222-4333-8444-555555555556",
          editedAt: "2026-08-01T10:00:00Z",
          payload: {
            schemaVersion: 1,
            entryType: "PaymentCard",
            title: "Broken Card",
            favorite: false,
            card: {
              bankId: "aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee",
              cardholder: "",
              cardNumber: "1234",
              expiration: "",
              cvv: "",
              pin: "",
              notes: "",
            },
          },
        },
      ],
    });
    assert.deepEqual(await dev.rt.validateBackupOffline({ fileJson: danglingJson }), {
      ok: false,
      code: "dangling_bank_reference",
    });
    assert.deepEqual(await dev.rt.validateBackupOffline({ fileJson: "{bad json" }), {
      ok: false,
      code: "invalid_json",
    });
  } finally {
    h.close();
  }
});

test("Slice 1C: Online staged restore (A13 fresh password, A18 live edit + 2nd edit + Cancel vs Restore anyway, A17 export allowed, B5 post-restore reset)", async () => {
  const h = await createTestHarness("2026-08-01T10:00:00Z");
  try {
    const devA = await h.registerRealAccount("member_restore_a", "RestoreЁMaster#2026!", "laptop-A");
    const devB = await h.loginAdditionalDevice("member_restore_a", "RestoreЁMaster#2026!", "phone-B");

    // Seed initial entry on Device A (gen 1, seq 1), export a backup with createdAt = 30 days ago
    await devA.rt.saveDraftEntry({
      draft: makeDraft(
        h.clientCore,
        {
          schemaVersion: 1,
          entryType: "Password",
          title: "Restored Entry One",
          favorite: true,
          password: { username: "u1", password: "p1", notes: "" },
        },
        "2026-07-02T10:00:00Z",
      ),
    });
    devA.rt.triggerSyncNow();
    await devA.rt.whenIdle();

    const backupExp = devA.rt.exportPlaintextBackup({
      freshAuthVerified: true,
      plaintextWarningAccepted: true,
      nowUtc: "2026-07-02T10:00:00Z", // 30 days before restore!
    });
    assert.equal(backupExp.ok, true);
    if (!backupExp.ok) throw new Error("backup export failed");
    const backupVal = await devA.rt.validateBackupOffline({ fileJson: backupExp.exported.fileJson });
    assert.equal(backupVal.ok, true);
    if (!backupVal.ok) throw new Error("backup val failed");

    // Add a second entry + draft on Device A before restore so we verify replacement wipes them
    await devA.rt.saveDraftEntry({
      draft: makeDraft(
        h.clientCore,
        {
          schemaVersion: 1,
          entryType: "SimpleNote",
          title: "Entry To Be Discarded",
          favorite: false,
          simpleNote: { body: "will be replaced" },
        },
        h.isoNow(),
      ),
    });
    await devA.rt.saveLocalDraft(
      makeDraft(
        h.clientCore,
        {
          schemaVersion: 1,
          entryType: "SimpleNote",
          title: "Draft To Be Wiped On Restore",
          favorite: false,
          simpleNote: { body: "wiped on gen switch" },
        },
        h.isoNow(),
      ),
    );
    devA.rt.triggerSyncNow();
    await devA.rt.whenIdle();
    devB.rt.triggerSyncNow();
    await devB.rt.whenIdle();

    // 1. Offline restore rejected
    devA.rt.setOnline(false);
    assert.deepEqual(
      await devA.rt.startRestoreFromValidatedBackup({
        backup: backupVal.backup,
        lossWarningAccepted: true,
        currentPassword: devA.masterPassword,
        kdfWasmSource: kdfWasmBytes,
        currentKdfParams: FAST_KDF,
      }),
      { outcome: "Rejected", code: "offline_restore_not_allowed" },
    );
    devA.rt.setOnline(true);

    // 2. A13 Wrong master password rejected cleanly without mutating live vault!
    const wrongPwRes = await devA.rt.startRestoreFromValidatedBackup({
      backup: backupVal.backup,
      lossWarningAccepted: true,
      currentPassword: "WrongRestorePassword#1!",
      kdfWasmSource: kdfWasmBytes,
      currentKdfParams: FAST_KDF,
    });
    assert.deepEqual(wrongPwRes, { outcome: "AuthFailed" });
    assert.equal(devA.rt.getState().mode, "Unlocked", "failed auth cancels pending restore cleanly");
    assert.equal(devA.rt.getState().generation, 1);

    // 3. A17 Read-Only Unknown Outcome: edits blocked, offline export STILL ALLOWED!
    const unkRes = await devA.rt.startRestoreFromValidatedBackup({
      backup: backupVal.backup,
      lossWarningAccepted: true,
      currentPassword: devA.masterPassword,
      kdfWasmSource: kdfWasmBytes,
      currentKdfParams: FAST_KDF,
      faults: { dropBeforeActivate: true },
    });
    assert.equal(unkRes.outcome, "StillUnknown");
    assert.equal(devA.rt.getState().mode, "RestoreReadOnly");
    // Export STILL works in RestoreReadOnly (A17)!
    const exportWhileReadOnly = devA.rt.exportPlaintextBackup({
      freshAuthVerified: true,
      plaintextWarningAccepted: true,
    });
    assert.equal(exportWhileReadOnly.ok, true, "A17 read-only MUST allow offline export");
    // Cancel / resolve uncommitted restore via A22 -> lifts RestoreReadOnly, keeps gen 1!
    await devA.rt.cancelPendingRestore();
    assert.equal(devA.rt.getState().mode, "Unlocked");
    assert.equal(devA.rt.getState().generation, 1);

    // 4. A18 Live edit during staging -> RevisionChanged -> 2nd live edit -> RevisionChanged again -> Restore anyway commits gen 2!
    // Snooze reminder beforehand to prove B5 resets snooze on restore!
    await devA.rt.snoozeBackupReminder(h.isoNow());
    assert.ok(devA.rt.getBackupMeta().snoozedUntil);

    const a18First = await devA.rt.startRestoreFromValidatedBackup({
      backup: backupVal.backup,
      lossWarningAccepted: true,
      currentPassword: devA.masterPassword,
      kdfWasmSource: kdfWasmBytes,
      currentKdfParams: FAST_KDF,
      pauseBeforeActivateForTest: async () => {
        // Device B pushes a live edit while Device A is staging!
        h.advanceMs(2_000);
        await devB.rt.saveDraftEntry({
          draft: makeDraft(
            h.clientCore,
            {
              schemaVersion: 1,
              entryType: "Code",
              title: "Concurrent Edit 1",
              favorite: false,
              code: { code: "111", notes: "" },
            },
            h.isoNow(),
          ),
        });
        devB.rt.triggerSyncNow();
        await devB.rt.whenIdle();
      },
    });
    assert.equal(a18First.outcome, "RevisionChanged");
    if (a18First.outcome !== "RevisionChanged") throw new Error("expected RevisionChanged");
    const revAfterEdit1 = a18First.currentContentRevision;
    assert.equal(devA.rt.getState().generation, 1, "live vault untouched on RevisionChanged");
    devA.rt.pollTick();
    await devA.rt.whenIdle();
    assert.equal(devA.rt.getState().pendingOp?.opId, a18First.ticket.opId);
    const activations = h.requests.filter(r => r.endsWith("/activate")).length;
    const badRevision = await devA.rt.reconfirmRestoreAfterRevisionChange({
      currentContentRevision: revAfterEdit1 + 1, currentPassword: devA.masterPassword,
      kdfWasmSource: kdfWasmBytes, currentKdfParams: FAST_KDF,
    });
    assert.equal(badRevision.outcome, "Rejected");
    assert.equal(h.requests.filter(r => r.endsWith("/activate")).length, activations);

    // Device B pushes a SECOND live edit BEFORE Device A clicks Restore anyway!
    h.advanceMs(2_000);
    await devB.rt.saveDraftEntry({
      draft: makeDraft(
        h.clientCore,
        {
          schemaVersion: 1,
          entryType: "Code",
          title: "Concurrent Edit 2",
          favorite: false,
          code: { code: "222", notes: "" },
        },
        h.isoNow(),
      ),
    });
    devB.rt.triggerSyncNow();
    await devB.rt.whenIdle();

    const staleReconfirm = await devA.rt.reconfirmRestoreAfterRevisionChange({
      currentContentRevision: revAfterEdit1,
      currentPassword: devA.masterPassword,
      kdfWasmSource: kdfWasmBytes,
      currentKdfParams: FAST_KDF,
    });
    assert.equal(staleReconfirm.outcome, "RevisionChanged");
    if (staleReconfirm.outcome !== "RevisionChanged") throw new Error("expected 2nd RevisionChanged");
    const revAfterEdit2 = staleReconfirm.currentContentRevision;
    assert.ok(revAfterEdit2 > revAfterEdit1);

    // Fresh "Restore anyway" bound to revAfterEdit2 commits generation 2 atomically!
    const committed = await devA.rt.reconfirmRestoreAfterRevisionChange({
      currentContentRevision: revAfterEdit2,
      currentPassword: devA.masterPassword,
      kdfWasmSource: kdfWasmBytes,
      currentKdfParams: FAST_KDF,
    });
    assert.deepEqual(committed, { outcome: "Committed", newGeneration: 2 });
    assert.equal(devA.rt.getState().generation, 2);
    assert.equal(devA.rt.getState().mode, "Unlocked");
    assert.equal((await devA.store.listDrafts()).length, 0, "confirmed restore wipes prior-gen drafts");
    assert.equal(devA.rt.searchVault({}).items.length, 1);
    assert.equal(devA.rt.searchVault({}).items[0].title, "Restored Entry One");

    // B5: Post-restore reminder reset: snooze cleared, restored data starts covered, source file date kept separate!
    const bmA = devA.rt.getBackupMeta();
    assert.equal(bmA.snoozedUntil, null, "snooze reset on restore (B5)");
    assert.equal(bmA.lastRestoreSourceCreatedAt, "2026-07-02T10:00:00Z", "file creation date kept separate (B5)");
    assert.ok(bmA.lastRestoreAt && bmA.lastRestoreAt.startsWith("2026-08-01"));
    assert.equal(devA.rt.isBackupCovered(), true, "restored data starts covered");
    assert.equal(devA.rt.evaluateBackupReminder(h.isoNow()).showReminder, false);

    // Device B reconnects -> wipes gen 1, downloads gen 2, also starts covered!
    devB.rt.triggerSyncNow();
    await devB.rt.whenIdle();
    await devB.rt.syncBackupMetaFromServer();
    assert.equal(devB.rt.getState().generation, 2);
    assert.equal(devB.rt.searchVault({}).items.length, 1);
    assert.equal(devB.rt.isBackupCovered(), true);
  } finally {
    h.close();
  }
});

test("Slice 1C: §5/B5 7-day backup reminder, 1-week snooze, download != confirm & Zoom Out #5 laptop-vs-phone race", async () => {
  const h = await createTestHarness("2026-08-01T10:00:00Z");
  try {
    const laptop = await h.registerRealAccount("member_rem_1", "ReminderЁMaster#2026!", "laptop");
    const phone = await h.loginAdditionalDevice("member_rem_1", "ReminderЁMaster#2026!", "phone");

    // 1. Empty vault -> no reminder
    assert.equal(laptop.rt.evaluateBackupReminder(h.isoNow()).reason, "no_entries");

    // 2. First save on Day 0 -> sync to phone (seq 1)
    await laptop.rt.saveDraftEntry({
      draft: makeDraft(
        h.clientCore,
        {
          schemaVersion: 1,
          entryType: "Password",
          title: "Entry 1",
          favorite: false,
          password: { username: "u", password: "p", notes: "" },
        },
        h.isoNow(),
      ),
    });
    laptop.rt.triggerSyncNow();
    await laptop.rt.whenIdle();
    phone.rt.triggerSyncNow();
    await phone.rt.whenIdle();

    // Day 6 -> within 7 days (no reminder yet)
    h.advanceDays(6);
    assert.equal(laptop.rt.evaluateBackupReminder(h.isoNow()).showReminder, false);
    assert.equal(laptop.rt.evaluateBackupReminder(h.isoNow()).reason, "within_7_days");

    // Day 7 -> reminder due!
    h.advanceDays(1);
    const day7 = laptop.rt.evaluateBackupReminder(h.isoNow());
    assert.equal(day7.showReminder, true);
    assert.equal(day7.daysSinceBaseline, 7);

    // Snooze 1 week -> hidden on Day 13, reappears on Day 14!
    await laptop.rt.snoozeBackupReminder(h.isoNow());
    h.advanceDays(6);
    assert.equal(laptop.rt.evaluateBackupReminder(h.isoNow()).reason, "snoozed");
    h.advanceDays(1);
    assert.equal(laptop.rt.evaluateBackupReminder(h.isoNow()).showReminder, true);

    // 3. Zoom Out #5 race: Laptop exports at seq 1 (WITHOUT confirming yet!),
    //    Phone pushes an offline edit -> server assigns seq 2,
    //    THEN Laptop clicks "Yes, I saved the file" -> server records covered_server_seq = 1 (frozen at export time!)
    const laptopExp = laptop.rt.exportPlaintextBackup({
      freshAuthVerified: true,
      plaintextWarningAccepted: true,
    });
    assert.equal(laptopExp.ok, true);
    // Starting download alone does NOT clear reminder!
    assert.equal(laptop.rt.evaluateBackupReminder(h.isoNow()).showReminder, true);

    // Phone creates & pushes seq 2 BEFORE Laptop confirms saving!
    await phone.rt.saveDraftEntry({
      draft: makeDraft(
        h.clientCore,
        {
          schemaVersion: 1,
          entryType: "SimpleNote",
          title: "Phone New Entry Seq 2",
          favorite: false,
          simpleNote: { body: "absent from laptop backup" },
        },
        h.isoNow(),
      ),
    });
    phone.rt.triggerSyncNow();
    await phone.rt.whenIdle();
    assert.equal(phone.rt.getState().latestSavedServerSeq, 2);

    // Now Laptop confirms saving the file exported at seq 1!
    assert.deepEqual(await laptop.rt.confirmSavedBackupExport(), { ok: true });
    assert.equal(laptop.rt.getState().serverCoveredSeq, 1);

    // Phone syncs status & backup meta: server_covered_seq is 1, phone has seq 2 -> NOT COVERED!
    phone.rt.triggerSyncNow();
    await phone.rt.whenIdle();
    await phone.rt.syncBackupMetaFromServer();
    assert.equal(phone.rt.isBackupCovered(), false, "Zoom Out #5: laptop export at seq 1 MUST NOT cover phone seq 2");
  } finally {
    h.close();
  }
});

test("Slice 1C: Offline EN/RU localization, Light/Dark/System themes & B3/R5/R11 zero-secret local diagnostics", async () => {
  const h = await createTestHarness("2026-08-01T10:00:00Z");
  try {
    // 1. Offline EN/RU I18nController (auto-detect device lang + manual override + dates + error codes)
    const memStorage = new Map<string, string>();
    const kv = {
      getItem: (k: string) => memStorage.get(k) ?? null,
      setItem: (k: string, v: string) => { memStorage.set(k, v); },
      removeItem: (k: string) => { memStorage.delete(k); },
    };
    const i18nRuDefault = new I18nController({ storage: kv, getDeviceLang: () => "ru-RU" });
    assert.equal(i18nRuDefault.getLocale(), "ru");
    assert.equal(i18nRuDefault.t("backupNowBtn"), "Сделать копию");
    assert.equal(i18nRuDefault.translateError("unsupported_future_version"), "Резервная копия создана в более новой версии формата. Обновите приложение.");
    assert.ok(i18nRuDefault.formatDate("2026-08-01T10:00:00Z").length > 0);

    i18nRuDefault.setPreference("en");
    assert.equal(i18nRuDefault.getLocale(), "en");
    assert.equal(i18nRuDefault.t("backupNowBtn"), "Back up now");
    assert.equal(i18nRuDefault.t("restoreReadOnlyNotice"), "Checking whether restore completed. Reconnect to continue.");
    assert.equal(i18nRuDefault.entryTypeLabel("PaymentCard"), "Payment card");

    // 2. Single-file Light/Dark/System ThemeController (works offline & before unlock)
    let systemDark = true;
    let appliedTheme = "";
    const themeCtrl = new ThemeController({
      storage: kv,
      getSystemDark: () => systemDark,
      applyDom: (resolved) => { appliedTheme = resolved; },
    });
    assert.equal(themeCtrl.getPreference(), "system");
    assert.equal(appliedTheme, "dark");
    systemDark = false;
    themeCtrl.apply();
    assert.equal(appliedTheme, "light");
    themeCtrl.setPreference("dark");
    assert.equal(appliedTheme, "dark");
    assert.equal(fs.existsSync(path.join(root, "web", "src", "themes", "light.css")), true);
    assert.equal(fs.existsSync(path.join(root, "web", "src", "themes", "dark.css")), true);

    // 3. Language switch NEVER changes user vault text or exported backup contents!
    const dev = await h.registerRealAccount("member_diag_1", "DiagЁMaster#2026!", "diag-device");
    const canarySecret = "CANARY_SUPER_SECRET_PASSWORD_98765";
    const canaryNote = "CANARY_NOTE_BODY_43210";
    const entrySaved = await dev.rt.saveDraftEntry({
      draft: makeDraft(
        h.clientCore,
        {
          schemaVersion: 1,
          entryType: "WebsiteLogin",
          title: "Мой Портал",
          favorite: false,
          website: {
            url: "https://portal.example",
            username: "CANARY_USERNAME_XYZ",
            email: "",
            password: canarySecret,
            notes: canaryNote,
          },
        },
        h.isoNow(),
      ),
    });
    assert.equal(entrySaved.ok, true);
    if (!entrySaved.ok) throw new Error("entry save failed");

    i18nRuDefault.setPreference("en");
    const expEn = dev.rt.exportPlaintextBackup({ freshAuthVerified: true, plaintextWarningAccepted: true, nowUtc: "2026-08-01T10:00:00Z" });
    i18nRuDefault.setPreference("ru");
    const expRu = dev.rt.exportPlaintextBackup({ freshAuthVerified: true, plaintextWarningAccepted: true, nowUtc: "2026-08-01T10:00:00Z" });
    assert.equal(expEn.ok && expRu.ok, true);
    if (!expEn.ok || !expRu.ok) throw new Error("export failed");
    assert.equal(expEn.exported.fileJson, expRu.exported.fileJson, "changing language must NEVER change backup contents");

    // 4. B3 / R11 / R5 Local-only Diagnostics Canary Audit: ZERO secrets, ZERO IDs!
    await dev.rt.refreshServiceHealth();
    const diag = await dev.rt.getDiagnosticsSnapshot();
    const diagJson = JSON.stringify(diag);
    assert.ok(diag.appVersion.length > 0);
    assert.ok(diag.clientWasmSha256.length === 12);
    assert.ok(diag.serviceWasmSha256 && diag.serviceWasmSha256.length === 12);
    for (const canary of [
      canarySecret,
      canaryNote,
      "CANARY_USERNAME_XYZ",
      dev.masterPassword,
      dev.accountId,
      dev.deviceAuthId,
      entrySaved.entryId,
      "member_diag_1",
      "Мой Портал",
    ]) {
      assert.equal(diagJson.includes(canary), false, `Diagnostics MUST NEVER leak canary: ${canary}`);
    }
  } finally {
    h.close();
  }
});
