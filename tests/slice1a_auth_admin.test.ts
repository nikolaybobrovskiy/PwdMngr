import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

import {
  cancelAdminInvite,
  demoteAdmin,
  issueAdminInvite,
  promoteMember,
} from "../cli/owner_ops.ts";
import {
  base64ToBytes,
  bytesToBase64,
  loadClientCore,
  type ClientState,
} from "../generated/ak0/ClientCore/ClientCore.ts";
import { loadWorkerCore } from "../generated/ak0/WorkerCore/WorkerCore.ts";
import {
  registerFromInvite,
  signInOnline,
  type AuthSessionBundle,
} from "../web/src/adapters/accountFlow.ts";
import { IdbAccountStore, InMemoryAccountStore } from "../web/src/adapters/idb.ts";
import type { WorkerCommand, WorkerMessage } from "../web/src/worker/vaultWorker.ts";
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

// Fast Argon2id params for automated integration test speed (production uses 32-64 MiB)
const TEST_KDF: KdfParams = { memoryKib: 256, iterations: 2, parallelism: 1 };
const HMAC_SECRET = "slice1a-synthetic-test-hmac-key-at-least-32-bytes";

async function createEnv() {
  const db = new SqliteD1Database(":memory:");
  db.applyMigrationFile(migrationPath);
  const logs: PrivacySafeLogEntry[] = [];
  let clock = new Date("2026-07-01T10:00:00Z");

  const clientCore = await loadClientCore(clientWasmBytes);
  const workerCore = await loadWorkerCore(workerWasmBytes);
  const handler = createWorkerHandler(async () => workerCore);

  const env: WorkerEnv = {
    DB: db,
    TICKET_HMAC_KEY: HMAC_SECRET,
    MIN_SYNC_VERSION: "1",
    ALLOW_TEST_BOOTSTRAP: "false", // Production mode: test bootstrap strictly disabled!
    now: () => clock,
    logSink: (e) => logs.push(e),
  };

  const fetchFn: FetchLike = async (input, init) => {
    const req = input instanceof Request ? input : new Request(String(input), init);
    return handler(req, env);
  };

  async function api(method: string, pathname: string, token?: string, body?: unknown) {
    const resp = await fetchFn(`https://pwdmngr.local${pathname}`, {
      method,
      headers: {
        ...(token ? { authorization: `Bearer ${token}` } : {}),
        ...(body !== undefined ? { "content-type": "application/json" } : {}),
      },
      body: body !== undefined ? JSON.stringify(body) : undefined,
    });
    const data = (await resp.json().catch(() => ({}))) as Record<string, unknown>;
    return { status: resp.status, data };
  }

  function makeRuntimeFromSession(session: AuthSessionBundle, transport = fetchFn) {
    const store = new InMemoryAccountStore();
    const initialState: ClientState = {
      accountId: session.accountId,
      deviceAuthId: session.deviceAuthId,
      mode: "Locked",
      sessionEpoch: 1,
      generation: session.activeGeneration,
      lastSeq: 0,
      latestSavedServerSeq: 0,
      passwordVersion: session.passwordVersion,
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
    const runtime = new VaultRuntime({
      core: clientCore,
      store,
      apiBaseUrl: "https://pwdmngr.local",
      bearerToken: session.token,
      initialState,
      fetchFn: transport,
      now: () => clock,
    });
    runtime.localKdfSaltB64 = session.kdfSaltB64;
    runtime.localWrappedVaultKey = session.wrappedVaultKey;
    runtime.unlockWithVaultKey(session.vaultKeyB64);
    return { runtime, store };
  }

  async function deriveVerifierFor(password: string, session: AuthSessionBundle): Promise<string> {
    const kdf = await deriveArgon2idDisposable(
      kdfWasmBytes,
      password,
      base64ToBytes(session.kdfSaltB64),
      session.kdfParams,
    );
    const v = clientCore.deriveAccountAuthVerifier(bytesToBase64(kdf.key), session.accountId);
    kdf.key.fill(0);
    if (!v.ok) throw new Error("verifier derive failed");
    return v.value;
  }

  return {
    db,
    logs,
    clientCore,
    workerCore,
    fetchFn,
    api,
    makeRuntimeFromSession,
    deriveVerifierFor,
    now: () => clock,
    advanceSeconds: (secs: number) => {
      clock = new Date(clock.getTime() + secs * 1000);
    },
    setClock: (iso: string) => {
      clock = new Date(iso);
    },
  };
}

test("A40 master password policy: boundaries, Cyrillic Ё/₽, no trim, local blocklist, 5-segment strength", async () => {
  const client = await loadClientCore(clientWasmBytes);

  // Boundaries: 14, 15, 128, 129
  assert.equal(client.checkMasterPassword("Abcdefghijk1!x").ok, false); // 14
  assert.equal(client.checkMasterPassword("Abcdefghijkl1!x").ok, true); // 15
  assert.equal(client.checkMasterPassword("A1!" + "k".repeat(125)).ok, true); // 128
  assert.equal(client.checkMasterPassword("A1!" + "k".repeat(126)).tooLong, true); // 129

  // Never trims leading/trailing spaces (spaces count for length, not as symbol)
  const padded = client.checkMasterPassword("  Abcdefghijk1!  ");
  assert.equal(padded.length, 17);
  assert.equal(padded.ok, true);
  const spacesNoSymbol = client.checkMasterPassword("  Abcdefghijk12  ");
  assert.equal(spacesNoSymbol.hasSymbol, false);
  assert.equal(spacesNoSymbol.ok, false);

  // Cyrillic Ё uppercase & Ruble symbol ₽
  const ru = client.checkMasterPassword("ёлкаЁжикпароль1₽");
  assert.equal(ru.ok, true);
  assert.equal(ru.isBlocklisted, false);

  // Local EN & RU blocklist rejects weak padded defaults
  for (const weak of [
    "Password1234567!",
    "Qwerty123456789!",
    "MasterPassword1!",
    "Пароль123456789!",
    "СемейныйПароль1!",
    "Aaaaaaaaaaaa1!x",
  ]) {
    const r = client.checkMasterPassword(weak);
    assert.equal(r.ok, false, `Expected blocklisted password to be rejected: ${weak}`);
    assert.equal(r.isBlocklisted, true);
    assert.equal(r.strengthScore, 1);
  }

  // 5-segment strength progression
  assert.equal(client.checkMasterPassword("").strengthScore, 0);
  assert.equal(client.checkMasterPassword("Short1!").strengthScore, 1);
  assert.equal(client.checkMasterPassword("Abcdefghijkl1!x").strengthScore, 3); // 15 chars, 3 classes
  assert.equal(client.checkMasterPassword("AbcdefghijklMnop1!xy").strengthScore, 4); // 20 chars
  assert.equal(client.checkMasterPassword("CorrectHorseBatteryStaple1!").strengthScore, 5); // 27 chars
});

test("A30/A34/A35/A36/A37: Owner 15m admin invite, single-use race, 24h member invite, username uniqueness", async () => {
  const h = await createEnv();
  try {
    // 1. Owner issues admin invite #1 (15m), then replaces it -> #1 cancelled atomically (A37)
    const inv1 = await issueAdminInvite(h.db, h.now());
    assert.equal(inv1.replacedPriorCount, 0);
    const prev1 = await h.api("POST", "/api/invites/preview", undefined, { token: inv1.token });
    assert.equal(prev1.data.valid, true);
    assert.equal(prev1.data.role, "Admin");
    // Preview MUST NOT consume the invite (A34)
    const prev1Again = await h.api("POST", "/api/invites/preview", undefined, { token: inv1.token });
    assert.equal(prev1Again.data.valid, true);

    const inv2 = await issueAdminInvite(h.db, h.now());
    assert.equal(inv2.replacedPriorCount, 1);
    assert.equal(
      (await h.api("POST", "/api/invites/preview", undefined, { token: inv1.token })).data.status,
      "Cancelled",
    );

    // 2. Expiry boundary: 15m + 1s expires admin invite (A37)
    h.advanceSeconds(15 * 60 + 1);
    const expReg = await registerFromInvite({
      core: h.clientCore,
      kdfWasmSource: kdfWasmBytes,
      apiBaseUrl: "https://pwdmngr.local",
      inviteToken: inv2.token,
      username: "admin_one",
      password: "AdminЁPassphrase#2026!",
      deviceLabel: "admin-laptop",
      kdfParams: TEST_KDF,
      fetchFn: h.fetchFn,
    });
    assert.equal(expReg.ok, false);
    if (!expReg.ok) assert.equal(expReg.code, "invite_expired");

    // 3. Issue fresh admin invite #3 & test cancelAdminInvite
    const inv3 = await issueAdminInvite(h.db, h.now());
    const cancelRes = await cancelAdminInvite(h.db, h.now());
    assert.equal(cancelRes.cancelledCount, 1);
    assert.equal(
      (await h.api("POST", "/api/invites/preview", undefined, { token: inv3.token })).data.status,
      "Cancelled",
    );

    // 4. Issue fresh admin invite #4 and race TWO concurrent registrations -> exactly ONE succeeds!
    const inv4 = await issueAdminInvite(h.db, h.now());
    const [raceA, raceB] = await Promise.all([
      registerFromInvite({
        core: h.clientCore,
        kdfWasmSource: kdfWasmBytes,
        apiBaseUrl: "https://pwdmngr.local",
        inviteToken: inv4.token,
        username: "Admin_Primary",
        password: "AdminЁPassphrase#2026!",
        deviceLabel: "admin-laptop",
        kdfParams: TEST_KDF,
        fetchFn: h.fetchFn,
      }),
      registerFromInvite({
        core: h.clientCore,
        kdfWasmSource: kdfWasmBytes,
        apiBaseUrl: "https://pwdmngr.local",
        inviteToken: inv4.token,
        username: "Admin_Racer",
        password: "RacerЁPassphrase#2026!",
        deviceLabel: "racer-laptop",
        kdfParams: TEST_KDF,
        fetchFn: h.fetchFn,
      }),
    ]);
    const winners = [raceA, raceB].filter((r) => r.ok);
    const losers = [raceA, raceB].filter((r) => !r.ok);
    assert.equal(winners.length, 1, "exactly one registration may win single-use invite");
    assert.equal(losers.length, 1);
    if (!winners[0].ok) throw new Error("unreachable");
    const admin1 = winners[0].session;
    assert.equal(admin1.isAdmin, true);

    // 5. Admin #1 issues ordinary member invite without password re-entry (A35, 24h TTL A36)
    const memInvResp = await h.api("POST", "/api/admin/invites", admin1.token);
    assert.equal(memInvResp.status, 201);
    const memToken = String(memInvResp.data.token);

    // Duplicate username MUST fail without burning the member invite!
    const dupUser = await registerFromInvite({
      core: h.clientCore,
      kdfWasmSource: kdfWasmBytes,
      apiBaseUrl: "https://pwdmngr.local",
      inviteToken: memToken,
      username: admin1.username.toUpperCase(), // case-insensitive collision!
      password: "MemberЁPassphrase#2026!",
      deviceLabel: "member-phone",
      kdfParams: TEST_KDF,
      fetchFn: h.fetchFn,
    });
    assert.equal(dupUser.ok, false);
    if (!dupUser.ok) assert.equal(dupUser.code, "username_taken");

    // 23h59m later -> STILL valid & unconsumed -> register member cleanly!
    h.advanceSeconds(24 * 60 * 60 - 60);
    const memReg = await registerFromInvite({
      core: h.clientCore,
      kdfWasmSource: kdfWasmBytes,
      apiBaseUrl: "https://pwdmngr.local",
      inviteToken: memToken,
      username: "member_alice",
      password: "MemberЁPassphrase#2026!",
      deviceLabel: "alice-phone",
      kdfParams: TEST_KDF,
      fetchFn: h.fetchFn,
    });
    assert.equal(memReg.ok, true);
    if (!memReg.ok) throw new Error("unreachable");
    assert.equal(memReg.session.isAdmin, false);

    // Ordinary member cannot issue invites (A35)
    assert.equal((await h.api("POST", "/api/admin/invites", memReg.session.token)).status, 403);

    // Test 24h + 1s member invite expiry (A36)
    const expMemInv = await h.api("POST", "/api/admin/invites", admin1.token);
    h.advanceSeconds(24 * 60 * 60 + 1);
    const expMemReg = await registerFromInvite({
      core: h.clientCore,
      kdfWasmSource: kdfWasmBytes,
      apiBaseUrl: "https://pwdmngr.local",
      inviteToken: String(expMemInv.data.token),
      username: "late_bob",
      password: "LateBobЁPassphrase#2026!",
      deviceLabel: "bob-phone",
      kdfParams: TEST_KDF,
      fetchFn: h.fetchFn,
    });
    assert.equal(expMemReg.ok, false);
    if (!expMemReg.ok) assert.equal(expMemReg.code, "invite_expired");
  } finally {
    h.db.close();
  }
});

test("A29/A31/A32/A33: Owner promote/demote, last-admin protection, atomic invite cancellation, no API promote/demote", async () => {
  const h = await createEnv();
  try {
    // Bootstrap Admin #1 and Member #1
    const aInv = await issueAdminInvite(h.db, h.now());
    const aReg = await registerFromInvite({
      core: h.clientCore,
      kdfWasmSource: kdfWasmBytes,
      apiBaseUrl: "https://pwdmngr.local",
      inviteToken: aInv.token,
      username: "admin_one",
      password: "AdminOneЁMaster#2026!",
      deviceLabel: "admin1-pc",
      kdfParams: TEST_KDF,
      fetchFn: h.fetchFn,
    });
    assert.equal(aReg.ok, true);
    if (!aReg.ok) throw new Error("unreachable");
    const admin1 = aReg.session;

    const mInv = await h.api("POST", "/api/admin/invites", admin1.token);
    const mReg = await registerFromInvite({
      core: h.clientCore,
      kdfWasmSource: kdfWasmBytes,
      apiBaseUrl: "https://pwdmngr.local",
      inviteToken: String(mInv.data.token),
      username: "member_two",
      password: "MemberTwoЁMaster#2026!",
      deviceLabel: "member2-pc",
      kdfParams: TEST_KDF,
      fetchFn: h.fetchFn,
    });
    assert.equal(mReg.ok, true);
    if (!mReg.ok) throw new Error("unreachable");
    const member2 = mReg.session;

    // Save an encrypted entry in member2's vault before promotion (A31 preserves vault & keys)
    const m2Rt = h.makeRuntimeFromSession(member2);
    const entryId = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa";
    m2Rt.runtime.saveEntry(entryId, "UpsertEntry", JSON.stringify({ title: "Member2 Secret Vault" }));
    await m2Rt.runtime.whenIdle();

    // A31/A32: Confirm no public API promote/demote endpoints exist
    assert.equal((await h.api("POST", "/api/admin/members/promote", admin1.token, {})).status, 404);
    assert.equal((await h.api("POST", "/api/admin/members/demote", admin1.token, {})).status, 404);

    // A29: Cannot demote sole active admin
    const badDemote = await demoteAdmin(h.db, h.workerCore, admin1.accountId, h.now());
    assert.deepEqual(badDemote, { ok: false, code: "last_admin_protected" });

    // A31: Owner promotes member2 -> Admin #2 (vault untouched!)
    const promo = await promoteMember(h.db, h.workerCore, member2.accountId, h.now());
    assert.equal(promo.ok, true);

    // A32: Admin #1 CANNOT disable or delete Admin #2 via API!
    const disAdmin2 = await h.api("POST", "/api/admin/members/disable", admin1.token, {
      targetAccountId: member2.accountId,
      enabled: false,
    });
    assert.equal(disAdmin2.status, 409);
    assert.equal(disAdmin2.data.code, "cannot_modify_admin_via_api");

    const admin1Verifier = await h.deriveVerifierFor("AdminOneЁMaster#2026!", admin1);
    const delAdmin2 = await h.api("POST", "/api/admin/members/delete", admin1.token, {
      targetAccountId: member2.accountId,
      targetUsername: "member_two",
      adminAuthVerifier: admin1Verifier,
      confirmIrreversible: true,
    });
    assert.equal(delAdmin2.status, 409);
    assert.equal(delAdmin2.data.code, "cannot_delete_admin_via_api");

    // A33: Admin #2 issues 2 unused member invites; Admin #1 issues 1; Owner issues 1 admin invite
    const a2Inv1 = String((await h.api("POST", "/api/admin/invites", member2.token)).data.token);
    const a2Inv2 = String((await h.api("POST", "/api/admin/invites", member2.token)).data.token);
    const a1Inv = String((await h.api("POST", "/api/admin/invites", admin1.token)).data.token);
    const ownerInv = await issueAdminInvite(h.db, h.now());

    // Owner demotes Admin #2 -> atomically cancels Admin #2's 2 unused invites ONLY!
    const demoteRes = await demoteAdmin(h.db, h.workerCore, member2.accountId, h.now());
    assert.deepEqual(demoteRes, {
      ok: true,
      accountId: member2.accountId,
      cancelledMemberInvites: 2,
    });
    assert.equal(
      (await h.api("POST", "/api/invites/preview", undefined, { token: a2Inv1 })).data.status,
      "Cancelled",
    );
    assert.equal(
      (await h.api("POST", "/api/invites/preview", undefined, { token: a2Inv2 })).data.status,
      "Cancelled",
    );
    // Admin #1's invite and Owner's invite remain untouched!
    assert.equal(
      (await h.api("POST", "/api/invites/preview", undefined, { token: a1Inv })).data.valid,
      true,
    );
    assert.equal(
      (await h.api("POST", "/api/invites/preview", undefined, { token: ownerInv.token })).data.valid,
      true,
    );

    // Re-promoting member2 NEVER revives the previously cancelled links (A33)
    assert.equal((await promoteMember(h.db, h.workerCore, member2.accountId, h.now())).ok, true);
    assert.equal(
      (await h.api("POST", "/api/invites/preview", undefined, { token: a2Inv1 })).data.status,
      "Cancelled",
    );

    // Member2's vault entry is still readable with the original vault key!
    const entries = await m2Rt.runtime.decryptStoredEntries();
    assert.equal(entries.length, 1);
    assert.equal(JSON.parse(entries[0].plaintextJson).title, "Member2 Secret Vault");
  } finally {
    h.db.close();
  }
});

async function passwordFixture(t: import("node:test").TestContext, intercept: (route: string, send: () => Promise<Response>) => Promise<Response>) {
  const h = await createEnv();
  t.after(() => h.db.close());
  const currentPassword = "TestOriginalЁMaster#2026!";
  const reg = await registerFromInvite({
    core: h.clientCore, kdfWasmSource: kdfWasmBytes, apiBaseUrl: "https://pwdmngr.local",
    inviteToken: (await issueAdminInvite(h.db, h.now())).token, username: "localtest",
    password: currentPassword, deviceLabel: "synthetic", kdfParams: TEST_KDF, fetchFn: h.fetchFn,
  });
  if (!reg.ok) throw new Error("fixture registration failed");
  const options = { currentPassword, currentKdfSaltB64: reg.session.kdfSaltB64, currentKdfParams: TEST_KDF,
    newPassword: "AnotherNewЁMaster#2026!", newKdfParams: TEST_KDF, kdfWasmSource: kdfWasmBytes };
  const { runtime, store } = h.makeRuntimeFromSession(reg.session, (input, init) =>
    intercept(new URL(String(input)).pathname, () => h.fetchFn(input, init)));
  return { runtime, store, h, session: reg.session, options };
}

test("B20: worker persists only the updated unlock profile and ignores stale init after restart", async t => {
  const { h, options, session, store } = await passwordFixture(t, (_, send) => send());
  const messages: WorkerMessage[] = [];
  const scope = { postMessage: (msg: WorkerMessage) => messages.push(msg), onmessage: async (_: { data: WorkerCommand }) => {} };
  const send = async (data: WorkerCommand) => { messages.length = 0; await scope.onmessage({ data }); };
  const before = Object.getOwnPropertyDescriptor(globalThis, "self");
  Object.defineProperty(globalThis, "self", { configurable: true, value: scope });
  t.after(async () => {
    await send({ type: "lock" });
    if (before) Object.defineProperty(globalThis, "self", before);
    else Reflect.deleteProperty(globalThis, "self");
  });
  // Only replace the storage and transport boundaries; run the actual worker and WASM.
  for (const name of Object.getOwnPropertyNames(InMemoryAccountStore.prototype)) {
    if (name === "constructor") continue;
    const method = name as keyof IdbAccountStore;
    t.mock.method(IdbAccountStore.prototype, method, Reflect.get(store, method).bind(store));
  }
  let submissions = 0;
  let loseReply = false;
  const requests: string[] = [];
  const schedule = globalThis.setTimeout;
  const poll: { tick?: () => Promise<void> } = {};
  t.mock.method(globalThis, "setTimeout", (fn: () => Promise<void>, delay?: number, ...args: unknown[]) => {
    if (delay === 60_000) {
      poll.tick = fn;
      // The test drives this callback explicitly; no real 60-second timer.
      return 1;
    }
    return schedule(fn, delay, ...args);
  });
  t.mock.method(globalThis, "fetch", async (input: string, init?: RequestInit) => {
    if (input === "local:core") return new Response(clientWasmBytes);
    if (input === "local:kdf") return new Response(kdfWasmBytes);
    requests.push(new URL(input).pathname);
    const response = await h.fetchFn(input, init);
    if (input.endsWith("/password-change")) {
      submissions++;
      if (loseReply) throw new TypeError("lost reply");
    }
    return response;
  });
  await import("../web/src/worker/vaultWorker.ts");
  const init = { type: "init", accountId: session.accountId, deviceAuthId: session.deviceAuthId,
    apiBaseUrl: "https://pwdmngr.local", bearerToken: session.token, clientWasmUrl: "local:core", kdfWasmUrl: "local:kdf",
    kdfSalt: session.kdfSaltB64, kdfMemoryKib: TEST_KDF.memoryKib, kdfIterations: TEST_KDF.iterations,
    kdfParallelism: 1, passwordVersion: 1, wrappedVaultKey: session.wrappedVaultKey } as const;
  const state = () => messages.findLast(m => m.type === "state");
  const result = () => messages.find(m => m.type === "password_result");
  // Cold offline unlock cannot rely on an offline event that happened before worker startup.
  await send({ ...init, online: false });
  const offlineStart = requests.length;
  await send({ type: "unlock", password: options.currentPassword });
  assert.equal(state()?.unlocked, true);
  assert.equal(requests.length, offlineStart, "cold offline unlock must not contact the server");
  assert.equal(state()?.sync.failed, false);
  await send({ type: "set_online", online: true });
  assert.ok(requests.includes("/api/status"));
  const connected = requests.length;
  await send({ type: "get_diagnostics", requestId: 42 });
  assert.equal(requests.length, connected, "opening local diagnostics must not call health or backup APIs");
  assert.equal(messages.find(m => m.type === "diagnostics")?.requestId, 42);
  // A file prepared for another panel cannot be confirmed by this panel.
  const exportOnce = async (panelId: number) => {
    await send({ type: "export_backup_plaintext", panelId, masterPassword: options.currentPassword,
      plaintextWarningAccepted: true });
    const reply = messages.find(m => m.type === "backup_exported");
    if (!reply?.ok || !reply.exportId) throw new Error("missing issued export identity");
    return reply.exportId;
  };
  const previousFile = await exportOnce(51);
  const selectedFile = await exportOnce(52);
  assert.notEqual(previousFile, selectedFile);
  await send({ type: "confirm_backup_saved", panelId: 51, exportId: previousFile });
  assert.ok(messages.some(m => m.type === "backup_confirmation" && m.panelId === 51 && !m.ok));
  assert.equal((await store.getBackupReminderMeta()).lastConfirmedBackupAt, null);
  await send({ type: "confirm_backup_saved", panelId: 52, exportId: selectedFile });
  assert.ok(messages.some(m => m.type === "backup_confirmation" && m.panelId === 52 && m.ok && m.meta?.lastConfirmedBackupAt));
  delete poll.tick;
  await send({ type: "lock", requestId: 81 });
  assert.ok(messages.some(m => m.type === "restart_locked" && m.requestId === 81 && m.ok));
  const getTick = () => poll.tick;
  const nextTick = getTick();
  if (!nextTick) throw new Error("a locked browser must continue status-only checks");
  const beforePoll = requests.length;
  await nextTick();
  assert.deepEqual(requests.slice(beforePoll), ["/api/status"]);
  const lockedStart = requests.length;
  await send({ type: "sync_now" });
  assert.deepEqual(requests.slice(lockedStart), ["/api/status"]);
  assert.equal(state()?.unlocked, false);
  await send({ type: "get_diagnostics", requestId: 43 });
  assert.equal(messages.some(m => m.type === "diagnostics"), false);

  await send(init);
  await send({ type: "unlock", password: options.currentPassword });
  assert.equal(state()?.unlocked, true);
  const change = { type: "change_password", requestId: 7, currentPassword: options.currentPassword,
    newPassword: options.newPassword, confirmPassword: options.newPassword } as const;
  await send({ ...change, confirmPassword: "" });
  assert.equal(result()?.code, "passwords_do_not_match");
  assert.equal(submissions, 0);
  await send({ ...change, currentPassword: "incorrect" });
  assert.equal(result()?.code, "invalid_current_password");
  await send(change);
  assert.equal(result()?.ok, true);
  assert.equal(result()?.requestId, 7);
  assert.equal(result()?.profile?.passwordVersion, 2);
  assert.equal(state()?.unlocked, true);
  assert.equal(state()?.state.generation, 1);
  assert.equal((await store.getMeta()).pendingOp, null);
  for (const secret of [options.currentPassword, options.newPassword, session.vaultKeyB64, session.token, "signature", "Verifier"]) {
    assert.equal(JSON.stringify([messages, await store.getMeta()]).includes(secret), false);
  }
  await send(init);
  assert.equal(state()?.state.passwordVersion, 2);
  await send({ type: "unlock", password: options.currentPassword });
  assert.equal(messages.some(m => m.type === "state" && m.unlocked), false);
  await send({ type: "unlock", password: options.newPassword });
  assert.equal(state()?.unlocked, true);
  loseReply = true;
  await send({ ...change, currentPassword: options.newPassword, newPassword: options.currentPassword, confirmPassword: options.currentPassword });
  assert.equal(result()?.code, "password_change_unknown_locked");
  assert.equal(state()?.unlocked, false);
  await send(init);
  assert.equal(state()?.state.mode, "Locked");
  assert.equal(state()?.state.passwordVersion, 3);
  assert.equal(messages.some(m => m.type === "state" && m.unlocked), false);
  await send(init);
  await send({ type: "unlock", password: options.currentPassword });
  assert.equal(state()?.unlocked, true);
  assert.equal(submissions, 3);

  // A42: another device changes the password. Re-authenticate online once and restart offline.
  const second = await signInOnline({ core: h.clientCore, kdfWasmSource: kdfWasmBytes,
    apiBaseUrl: init.apiBaseUrl, username: "localtest", password: options.currentPassword,
    deviceLabel: "synthetic-second", fetchFn: h.fetchFn });
  if (!second.ok) throw new Error("fixture sign-in failed");
  const remote = h.makeRuntimeFromSession(second.session);
  const changed = await remote.runtime.changeMasterPassword({ ...options, currentKdfSaltB64: second.session.kdfSaltB64 });
  assert.equal(changed.ok && changed.outcome, "Committed");
  await send({ type: "sync_now" });
  assert.equal(state()?.state.mode, "RequiresOnlineSignIn");
  assert.equal(state()?.unlocked, false);
  await send(init);
  assert.equal(state()?.state.mode, "RequiresOnlineSignIn");
  await send({ type: "unlock", password: options.currentPassword });
  assert.equal(messages.some(m => m.type === "state" && m.unlocked), false);
  await send({ type: "online_sign_in", existingAccountId: session.accountId, apiBaseUrl: init.apiBaseUrl,
    username: "localtest", password: options.newPassword, deviceLabel: "synthetic",
    clientWasmUrl: init.clientWasmUrl, kdfWasmUrl: init.kdfWasmUrl });
  const auth = messages.find(m => m.type === "auth_completed");
  if (!auth) throw new Error("missing reauth result");
  assert.equal(state()?.unlocked, true);
  await send({ ...init, ...auth, type: "init" });
  assert.equal(state()?.state.mode, "Locked");
  await send({ type: "set_online", online: false });
  await send({ type: "unlock", password: options.newPassword });
  assert.equal(state()?.unlocked, true);
});

test("B20: failed durable ticket write never submits or leaves a phantom password change", async t => {
  let submissions = 0;
  const { runtime, store, options } = await passwordFixture(t, async (path, send) => {
    if (path.endsWith("/password-change")) submissions++;
    return send();
  });
  const persist = store.persistPendingOp.bind(store);
  store.persistPendingOp = async (...args) => {
    if (args[0]) throw new Error("local write failed");
    return persist(...args);
  };
  const failed = await runtime.changeMasterPassword(options).catch(() => null);
  assert.equal(submissions, 0);
  assert.equal(runtime.getState().pendingOp == null, true); // WASM Option::None may be absent.
  assert.equal((await store.getMeta()).pendingOp, null);
  assert.equal(runtime.isUnlockedInMemory(), true);
  assert.deepEqual(failed, { ok: false, code: "local_storage_error" });
});

test("B20: a cancelled resolution cannot install stale unlock data after sign-out", async t => {
  const resolving = Promise.withResolvers<void>();
  const release = Promise.withResolvers<void>();
  const { runtime, store, options } = await passwordFixture(t, async (path, send) => {
    const response = await send();
    if (path.endsWith("/resolve")) { resolving.resolve(); await release.promise; }
    return response;
  });
  const originalSalt = runtime.localKdfSaltB64;
  await runtime.changeMasterPassword({ ...options, faults: { dropReplyAfterCommit: true } });
  runtime.triggerSyncNow();
  await resolving.promise;
  runtime.signOut(0, true);
  release.resolve();
  await runtime.whenIdle();
  assert.equal(runtime.getState().mode, "SignedOut");
  assert.equal(runtime.localKdfSaltB64 === originalSalt, true);
  assert.equal((await store.getMeta()).unlockProfile, undefined);
});

test("B20: offline and ticket transport errors never enter A43 or submit", async t => {
  let requests = 0;
  const { runtime, store, options } = await passwordFixture(t, async () => {
    requests++;
    throw new TypeError("connection lost");
  });
  runtime.setOnline(false);
  const offline = await runtime.changeMasterPassword(options).catch(() => null);
  assert.equal(requests, 0);
  assert.equal(offline?.ok, false);
  runtime.setOnline(true);
  assert.equal((await runtime.changeMasterPassword(options)).ok, false);
  assert.equal(requests, 1);
  assert.equal(runtime.isUnlockedInMemory(), true);
  assert.equal((await store.getMeta()).pendingOp, null);
});

test("B20: interrupted session during ticket acquisition cannot change the password after unlock", async t => {
  const ticket = Promise.withResolvers<void>();
  const release = Promise.withResolvers<void>();
  let submissions = 0;
  const { runtime, store, options, session } = await passwordFixture(t, async (path, send) => {
    if (path.endsWith("/ticket")) { ticket.resolve(); await release.promise; }
    if (path.endsWith("/password-change")) submissions++;
    return send();
  });
  const result = runtime.changeMasterPassword(options);
  await ticket.promise;
  runtime.lock();
  runtime.unlockWithVaultKey(session.vaultKeyB64);
  release.resolve();
  assert.equal((await result).ok, false);
  assert.equal(submissions, 0);
  assert.equal((await store.getMeta()).pendingOp, null);
});

test("B20: lock during submission prevents transient unlock, export and premature resolution", async t => {
  const submitted = Promise.withResolvers<void>();
  const release = Promise.withResolvers<void>();
  let resolves = 0;
  const { runtime, store, options, session } = await passwordFixture(t, async (path, send) => {
    if (path.endsWith("/password-change")) { submitted.resolve(); await release.promise; }
    if (path.endsWith("/resolve")) resolves++;
    return send();
  });
  const result = runtime.changeMasterPassword(options);
  await submitted.promise;
  assert.equal((await store.getMeta()).mode, "PasswordChangeUnknown");
  const exported = runtime.exportPlaintextBackup({ freshAuthVerified: true, plaintextWarningAccepted: true });
  runtime.lock();
  runtime.unlockWithVaultKey(session.vaultKeyB64);
  runtime.triggerSyncNow();
  await runtime.whenIdle();
  release.resolve();
  const response = await result;
  assert.equal(exported.ok, false);
  assert.equal(resolves, 0);
  assert.equal(response.ok && response.outcome, "Committed");
  assert.equal(runtime.getState().mode, "Locked");
  assert.equal(runtime.isUnlockedInMemory(), false);
  assert.equal((await store.getMeta()).unlockProfile?.passwordVersion, 2);
});

test("B20: lost HTTP reply after commit locks immediately, resolves without resubmission", async t => {
  let submissions = 0;
  const { runtime, store, options, session } = await passwordFixture(t, async (path, send) => {
    const response = await send();
    if (path !== "/api/account/password-change") return response;
    submissions++;
    assert.equal(response.status, 200);
    throw new TypeError("lost reply");
  });
  runtime.setDeviceAuthEnrolled(true);
  const result = await runtime.changeMasterPassword(options).catch(() => null);
  assert.equal(submissions, 1);
  assert.equal(runtime.getState().mode, "PasswordChangeUnknown");
  assert.equal(runtime.isUnlockedInMemory(), false);
  assert.equal((await store.getMeta()).pendingOp?.ticket.opId, result?.ok && result.ticket.opId);
  runtime.unlockWithVaultKey(session.vaultKeyB64);
  assert.equal(runtime.exportPlaintextBackup({ freshAuthVerified: true, plaintextWarningAccepted: true }).ok, false);
  runtime.triggerSyncNow();
  await runtime.whenIdle();
  assert.equal(submissions, 1);
  assert.equal(runtime.getState().mode, "Locked");
  assert.equal(runtime.getState().passwordVersion, 2);
  assert.equal(runtime.isDeviceAuthEnrolled(), false);
  assert.equal(runtime.isUnlockedInMemory(), false);
});

test("A13/A27/A38/A42/A43: Online password change, other-device A42 lock+recovery, A43 unknown outcomes", async () => {
  const h = await createEnv();
  try {
    const aInv = await issueAdminInvite(h.db, h.now());
    const pw1 = "OriginalЁMaster#2026!";
    const pw2 = "SecondNewЁMaster#2026!";
    const pw3 = "ThirdNewЁMaster#2026!";

    const reg = await registerFromInvite({
      core: h.clientCore,
      kdfWasmSource: kdfWasmBytes,
      apiBaseUrl: "https://pwdmngr.local",
      inviteToken: aInv.token,
      username: "carol",
      password: pw1,
      deviceLabel: "carol-laptop",
      kdfParams: TEST_KDF,
      fetchFn: h.fetchFn,
    });
    assert.equal(reg.ok, true);
    if (!reg.ok) throw new Error("unreachable");
    const laptopSess = reg.session;

    // Sign in on Phone as second device
    const phoneLogin = await signInOnline({
      core: h.clientCore,
      kdfWasmSource: kdfWasmBytes,
      apiBaseUrl: "https://pwdmngr.local",
      username: "carol",
      password: pw1,
      deviceLabel: "carol-phone",
      fetchFn: h.fetchFn,
    });
    assert.equal(phoneLogin.ok, true);
    if (!phoneLogin.ok) throw new Error("unreachable");
    const phoneSess = phoneLogin.session;
    assert.notEqual(phoneSess.deviceAuthId, laptopSess.deviceAuthId);

    const laptop = h.makeRuntimeFromSession(laptopSess);
    const phone = h.makeRuntimeFromSession(phoneSess);
    laptop.runtime.setDeviceAuthEnrolled(true);
    phone.runtime.setDeviceAuthEnrolled(true);

    // Save initial entry on laptop & sync to phone
    const e1 = "11111111-1111-4111-8111-111111111111";
    laptop.runtime.saveEntry(e1, "UpsertEntry", JSON.stringify({ title: "Before Pw Change" }));
    await laptop.runtime.whenIdle();
    phone.runtime.triggerSync();
    await phone.runtime.whenIdle();

    // Phone goes offline and saves a local pending edit!
    phone.runtime.setOnline(false);
    const ePhoneOffline = "22222222-2222-4222-8222-222222222222";
    phone.runtime.saveEntry(
      ePhoneOffline,
      "UpsertEntry",
      JSON.stringify({ title: "Phone Unsynced Edit Across Pw Change" }),
    );
    await phone.runtime.whenIdle();
    assert.equal(phone.runtime.getState().outboxCount, 1);

    // 1. Wrong current password must fail (A13)
    const wrongPw = await laptop.runtime.changeMasterPassword({
      currentPassword: "WrongCurrentЁPass#2026!",
      currentKdfSaltB64: laptop.runtime.localKdfSaltB64!,
      currentKdfParams: TEST_KDF,
      newPassword: pw2,
      newKdfParams: TEST_KDF,
      kdfWasmSource: kdfWasmBytes,
    });
    assert.equal(wrongPw.ok, true);
    if (wrongPw.ok) assert.equal(wrongPw.outcome, "DefinitivelyNotCommitted");
    assert.equal(laptop.runtime.getState().passwordVersion, 1);
    assert.equal(laptop.runtime.isDeviceAuthEnrolled(), true, "failed change must not reset enrollment");

    // 2. Uninterrupted password change pw1 -> pw2 (A38 + A27)
    const okChg = await laptop.runtime.changeMasterPassword({
      currentPassword: pw1,
      currentKdfSaltB64: laptop.runtime.localKdfSaltB64!,
      currentKdfParams: TEST_KDF,
      newPassword: pw2,
      newKdfParams: TEST_KDF,
      kdfWasmSource: kdfWasmBytes,
    });
    assert.equal(okChg.ok, true);
    if (okChg.ok) assert.equal(okChg.outcome, "Committed");
    assert.equal(laptop.runtime.getState().mode, "Unlocked");
    assert.equal(laptop.runtime.getState().passwordVersion, 2);
    assert.equal(laptop.runtime.getState().generation, 1, "A38: generation MUST NOT change");
    assert.equal(laptop.runtime.isDeviceAuthEnrolled(), false, "A27: initiating device auth reset");

    // 3. Phone reconnects -> A42 locks immediately to RequiresOnlineSignIn, resets device auth, PRESERVES outbox!
    phone.runtime.setOnline(true);
    phone.runtime.triggerSync();
    await phone.runtime.whenIdle();
    assert.equal(phone.runtime.getState().mode, "RequiresOnlineSignIn");
    assert.equal(phone.runtime.isUnlockedInMemory(), false);
    assert.equal(phone.runtime.isDeviceAuthEnrolled(), false);
    assert.equal((await phone.store.getMeta()).mode, "RequiresOnlineSignIn", "A42 must persist across restarts");
    assert.equal((await phone.store.readOutbox(10)).length, 1, "A42 must preserve pending outbox");

    // Phone re-signs in online with pw2 -> gets fresh deviceAuthId, preserves & pushes pending edit!
    const phoneReauth = await signInOnline({
      core: h.clientCore,
      kdfWasmSource: kdfWasmBytes,
      apiBaseUrl: "https://pwdmngr.local",
      username: "carol",
      password: pw2,
      deviceLabel: "carol-phone",
      fetchFn: h.fetchFn,
    });
    assert.equal(phoneReauth.ok, true);
    if (!phoneReauth.ok) throw new Error("unreachable");
    assert.notEqual(phoneReauth.session.deviceAuthId, phoneSess.deviceAuthId);
    phone.runtime.completeOnlineReauth({
      newDeviceAuthId: phoneReauth.session.deviceAuthId,
      newToken: phoneReauth.session.token,
      newPasswordVersion: phoneReauth.session.passwordVersion,
      activeGeneration: phoneReauth.session.activeGeneration,
      vaultKeyB64: phoneReauth.session.vaultKeyB64,
      kdfSaltB64: phoneReauth.session.kdfSaltB64,
      wrappedVaultKey: phoneReauth.session.wrappedVaultKey,
    });
    phone.runtime.setDeviceAuthEnrolled(true); // re-enrolled at passwordVersion 2
    phone.runtime.triggerSync();
    await phone.runtime.whenIdle();
    assert.equal(phone.runtime.getState().outboxCount, 0, "preserved offline edit synced cleanly");

    // Duplicate stale notice for passwordVersion=2 must NOT reset Phone's newer enrollment (A27/A42)!
    phone.runtime.dispatch({
      kind: "StatusCheckResult",
      opId: 999,
      epoch: phone.runtime.getState().sessionEpoch,
      snapshot: {
        status: "PasswordVersionChanged",
        activeGeneration: 1,
        headSeq: 2,
        contentRevision: 2,
        passwordVersion: 2,
        minSyncVersion: 1,
        coveredServerSeq: 0,
      },
      networkError: false,
    });
    assert.equal(phone.runtime.isDeviceAuthEnrolled(), true);

    // 4. A43 Interrupted BEFORE commit (dropBeforeSubmit: true) -> locks immediately, resolves Cancelled -> Locked
    laptop.runtime.setDeviceAuthEnrolled(true);
    const dropBefore = await laptop.runtime.changeMasterPassword({
      currentPassword: pw2,
      currentKdfSaltB64: laptop.runtime.localKdfSaltB64!,
      currentKdfParams: TEST_KDF,
      newPassword: pw3,
      newKdfParams: TEST_KDF,
      kdfWasmSource: kdfWasmBytes,
      faults: { dropBeforeSubmit: true },
    });
    assert.equal(dropBefore.ok, true);
    assert.equal(laptop.runtime.getState().mode, "PasswordChangeUnknown");
    assert.equal(laptop.runtime.isUnlockedInMemory(), false);
    assert.equal((await laptop.store.getMeta()).mode, "PasswordChangeUnknown");
    // Local unlock MUST be blocked while PasswordChangeUnknown!
    laptop.runtime.unlockWithVaultKey(laptopSess.vaultKeyB64);
    assert.equal(laptop.runtime.getState().mode, "PasswordChangeUnknown");
    assert.equal(laptop.runtime.isUnlockedInMemory(), false);

    // Reconnect & resolve -> DefinitivelyNotCommitted -> moves to Locked (NOT auto-unlocked), preserves enrollment
    laptop.runtime.triggerSync();
    await laptop.runtime.whenIdle();
    assert.equal(laptop.runtime.getState().mode, "Locked");
    assert.equal(laptop.runtime.isDeviceAuthEnrolled(), true);

    // 5. A43 Interrupted AFTER commit (dropReplyAfterCommit: true) -> resolves Committed(v3) -> Locked (NEVER auto-unlocks!)
    laptop.runtime.unlockWithVaultKey(laptopSess.vaultKeyB64);
    const dropAfter = await laptop.runtime.changeMasterPassword({
      currentPassword: pw2,
      currentKdfSaltB64: laptop.runtime.localKdfSaltB64!,
      currentKdfParams: TEST_KDF,
      newPassword: pw3,
      newKdfParams: TEST_KDF,
      kdfWasmSource: kdfWasmBytes,
      faults: { dropReplyAfterCommit: true },
    });
    assert.equal(dropAfter.ok, true);
    assert.equal(laptop.runtime.getState().mode, "PasswordChangeUnknown");

    // Reconnect & resolve -> Committed(v3), moves to Locked, resets device auth, updates local wrapped key!
    laptop.runtime.triggerSync();
    await laptop.runtime.whenIdle();
    assert.equal(laptop.runtime.getState().mode, "Locked");
    assert.equal(laptop.runtime.getState().passwordVersion, 3);
    assert.equal(laptop.runtime.isDeviceAuthEnrolled(), false);

    // Verify unlocking with pw3 using the updated local salt/wrappedVaultKey recovers exact same vault key!
    const kdf3 = await deriveArgon2idDisposable(
      kdfWasmBytes,
      pw3,
      base64ToBytes(laptop.runtime.localKdfSaltB64!),
      TEST_KDF,
    );
    const kek3 = h.clientCore.deriveAccountKek(bytesToBase64(kdf3.key), laptopSess.accountId);
    kdf3.key.fill(0);
    assert.equal(kek3.ok, true);
    if (!kek3.ok) throw new Error("unreachable");
    const unwrapped3 = h.clientCore.unwrapAccountVaultKey(
      kek3.value,
      laptopSess.accountId,
      3,
      laptop.runtime.localWrappedVaultKey!,
    );
    assert.deepEqual(unwrapped3, { ok: true, value: laptopSess.vaultKeyB64 });
  } finally {
    h.db.close();
  }
});

test("A13/A20/A21/A28/B8/A8-A9 & R5: Device revocation, disablement, A28 deletion, 6-month return, sign-out & log hygiene", async () => {
  const h = await createEnv();
  try {
    const adminPw = "AdminDelЁMaster#2026!";
    const memberPw = "MemberDelЁMaster#2026!";

    const aInv = await issueAdminInvite(h.db, h.now());
    const aReg = await registerFromInvite({
      core: h.clientCore,
      kdfWasmSource: kdfWasmBytes,
      apiBaseUrl: "https://pwdmngr.local",
      inviteToken: aInv.token,
      username: "admin_root",
      password: adminPw,
      deviceLabel: "admin-pc",
      kdfParams: TEST_KDF,
      fetchFn: h.fetchFn,
    });
    if (!aReg.ok) throw new Error("unreachable");
    const admin = aReg.session;

    const mInv = await h.api("POST", "/api/admin/invites", admin.token);
    const mReg = await registerFromInvite({
      core: h.clientCore,
      kdfWasmSource: kdfWasmBytes,
      apiBaseUrl: "https://pwdmngr.local",
      inviteToken: String(mInv.data.token),
      username: "dave_member",
      password: memberPw,
      deviceLabel: "dave-laptop",
      kdfParams: TEST_KDF,
      fetchFn: h.fetchFn,
    });
    if (!mReg.ok) throw new Error("unreachable");
    const daveLaptopSess = mReg.session;

    const davePhoneLogin = await signInOnline({
      core: h.clientCore,
      kdfWasmSource: kdfWasmBytes,
      apiBaseUrl: "https://pwdmngr.local",
      username: "dave_member",
      password: memberPw,
      deviceLabel: "dave-phone",
      fetchFn: h.fetchFn,
    });
    if (!davePhoneLogin.ok) throw new Error("unreachable");
    const davePhoneSess = davePhoneLogin.session;

    const daveLaptop = h.makeRuntimeFromSession(daveLaptopSess);
    const davePhone = h.makeRuntimeFromSession(davePhoneSess);

    // 1. Device list & A13/A21 single-device revocation
    const devList = await h.api("GET", "/api/devices", daveLaptopSess.token);
    assert.equal(devList.status, 200);
    assert.equal((devList.data.devices as unknown[]).length, 2);

    // Wrong password rejected (A13)
    const badRevoke = await h.api("POST", "/api/devices/revoke", daveLaptopSess.token, {
      targetDeviceAuthId: davePhoneSess.deviceAuthId,
      currentAuthVerifier: "wrong-verifier-base64-value",
    });
    assert.equal(badRevoke.status, 403);

    // Cross-tenant revoke attempt rejected (A19)
    const adminVerifier = await h.deriveVerifierFor(adminPw, admin);
    const crossRevoke = await h.api("POST", "/api/devices/revoke", admin.token, {
      targetDeviceAuthId: davePhoneSess.deviceAuthId,
      currentAuthVerifier: adminVerifier,
    });
    assert.equal(crossRevoke.status, 404);

    // Valid revoke -> davePhone wipes on reconnect, re-sign-in gets fresh deviceAuthId (A21)
    const daveVerifier = await h.deriveVerifierFor(memberPw, daveLaptopSess);
    const okRevoke = await h.api("POST", "/api/devices/revoke", daveLaptopSess.token, {
      targetDeviceAuthId: davePhoneSess.deviceAuthId,
      currentAuthVerifier: daveVerifier,
    });
    assert.equal(okRevoke.status, 200);
    davePhone.runtime.triggerSync();
    await davePhone.runtime.whenIdle();
    assert.equal(davePhone.store.wiped, true);

    const davePhoneReLogin = await signInOnline({
      core: h.clientCore,
      kdfWasmSource: kdfWasmBytes,
      apiBaseUrl: "https://pwdmngr.local",
      username: "dave_member",
      password: memberPw,
      deviceLabel: "dave-phone-reinstalled",
      fetchFn: h.fetchFn,
    });
    assert.equal(davePhoneReLogin.ok, true);
    if (!davePhoneReLogin.ok) throw new Error("unreachable");
    assert.notEqual(davePhoneReLogin.session.deviceAuthId, davePhoneSess.deviceAuthId);

    // 2. B8 Temporary account disablement -> locks & persists DisabledLocked, preserves data, reactivates cleanly
    daveLaptop.runtime.setOnline(false);
    daveLaptop.runtime.saveEntry(
      "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa",
      "UpsertEntry",
      JSON.stringify({ title: "Dave Offline Entry" }),
    );
    await daveLaptop.runtime.whenIdle();
    assert.equal(daveLaptop.runtime.getState().outboxCount, 1);

    const disResp = await h.api("POST", "/api/admin/members/disable", admin.token, {
      targetAccountId: daveLaptopSess.accountId,
      enabled: false,
    });
    assert.equal(disResp.status, 200);

    // New online login rejected while disabled
    const disLogin = await signInOnline({
      core: h.clientCore,
      kdfWasmSource: kdfWasmBytes,
      apiBaseUrl: "https://pwdmngr.local",
      username: "dave_member",
      password: memberPw,
      deviceLabel: "blocked-login",
      fetchFn: h.fetchFn,
    });
    assert.equal(disLogin.ok, false);
    if (!disLogin.ok) assert.equal(disLogin.code, "ACCOUNT_DISABLED");

    // Existing laptop polls status -> DisabledLocked persisted, outbox preserved!
    daveLaptop.runtime.setOnline(true);
    daveLaptop.runtime.triggerSync();
    await daveLaptop.runtime.whenIdle();
    assert.equal(daveLaptop.runtime.getState().mode, "DisabledLocked");
    assert.equal((await daveLaptop.store.getMeta()).mode, "DisabledLocked");
    assert.equal((await daveLaptop.store.readOutbox(10)).length, 1);

    // Re-enable member -> login succeeds again
    assert.equal(
      (
        await h.api("POST", "/api/admin/members/disable", admin.token, {
          targetAccountId: daveLaptopSess.accountId,
          enabled: true,
        })
      ).status,
      200,
    );

    // 3. A28 Permanent member deletion validation & A20 6-month offline device wipe
    // Target's own password MUST NOT authorize admin deletion!
    assert.equal(
      (
        await h.api("POST", "/api/admin/members/delete", admin.token, {
          targetAccountId: daveLaptopSess.accountId,
          targetUsername: "dave_member",
          adminAuthVerifier: daveVerifier,
          confirmIrreversible: true,
        })
      ).status,
      403,
    );
    // Mismatched typed username rejected
    assert.equal(
      (
        await h.api("POST", "/api/admin/members/delete", admin.token, {
          targetAccountId: daveLaptopSess.accountId,
          targetUsername: "wrong_username",
          adminAuthVerifier: adminVerifier,
          confirmIrreversible: true,
        })
      ).status,
      409,
    );
    // Valid A28 deletion commits atomically
    const delOk = await h.api("POST", "/api/admin/members/delete", admin.token, {
      targetAccountId: daveLaptopSess.accountId,
      targetUsername: "DAVE_MEMBER",
      adminAuthVerifier: adminVerifier,
      confirmIrreversible: true,
    });
    assert.equal(delOk.status, 200);

    // 6 months later: Dave's returning laptop checks /api/status -> AccountDeleted -> local wipe!
    h.advanceSeconds(180 * 24 * 60 * 60);
    daveLaptop.runtime.triggerSync();
    await daveLaptop.runtime.whenIdle();
    assert.equal(daveLaptop.store.wiped, true);

    // Username can be reused by a brand-new member account (distinct account_id),
    // while old deleted account_id is permanently blocked (A20)!
    const reuseInv = await h.api("POST", "/api/admin/invites", admin.token);
    const reuseReg = await registerFromInvite({
      core: h.clientCore,
      kdfWasmSource: kdfWasmBytes,
      apiBaseUrl: "https://pwdmngr.local",
      inviteToken: String(reuseInv.data.token),
      username: "dave_member",
      password: "NewDaveЁMaster#2026!",
      deviceLabel: "new-dave",
      kdfParams: TEST_KDF,
      fetchFn: h.fetchFn,
    });
    assert.equal(reuseReg.ok, true);
    if (!reuseReg.ok) throw new Error("unreachable");
    assert.notEqual(reuseReg.session.accountId, daveLaptopSess.accountId);

    // 4. A8/A9 Voluntary offline sign-out (warn when outbox/drafts exist, discard on confirm)
    const newDave = h.makeRuntimeFromSession(reuseReg.session);
    newDave.runtime.setOnline(false);
    newDave.runtime.saveEntry(
      "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb",
      "UpsertEntry",
      JSON.stringify({ title: "Unsynced Local Item" }),
    );
    await newDave.runtime.whenIdle();
    newDave.runtime.signOut(1, false);
    assert.equal(newDave.runtime.getState().mode, "Unlocked");
    assert.ok(newDave.runtime.notifications.includes("signout_confirm_required"));
    assert.equal(newDave.store.wiped, false);

    newDave.runtime.signOut(1, true);
    await newDave.runtime.whenIdle();
    assert.equal(newDave.runtime.getState().mode, "SignedOut");
    assert.equal(newDave.store.wiped, true);

    // 5. R5 Log Hygiene audit across all Slice 1A logs
    const logDump = JSON.stringify(h.logs);
    const forbidden = [
      adminPw,
      memberPw,
      aInv.token,
      String(mInv.data.token),
      admin.token,
      daveLaptopSess.token,
      davePhoneSess.token,
      admin.accountId,
      daveLaptopSess.accountId,
      davePhoneSess.deviceAuthId,
      "dave_member",
      "admin_root",
    ];
    for (const secret of forbidden) {
      assert.ok(!logDump.includes(secret), `R5 LOG LEAK DETECTED in Slice 1A logs!`);
    }
  } finally {
    h.db.close();
  }
});
