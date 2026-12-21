import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

import {
  loadClientCore,
  type ClientCore,
  type ClientState,
} from "../generated/ak0/ClientCore/ClientCore.ts";
import { loadWorkerCore } from "../generated/ak0/WorkerCore/WorkerCore.ts";
import { InMemoryAccountStore } from "../web/src/adapters/idb.ts";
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

const HMAC_SECRET = "synthetic-gate0-hmac-secret-32-bytes-minimum-key";

async function createTestHarness() {
  const db = new SqliteD1Database(":memory:");
  db.applyMigrationFile(migrationPath);
  const logs: PrivacySafeLogEntry[] = [];
  let clock = new Date("2026-06-01T10:00:00Z");

  const workerCore = await loadWorkerCore(workerWasmBytes);
  const clientCore = await loadClientCore(clientWasmBytes);
  const handler = createWorkerHandler(async () => workerCore);

  const env: WorkerEnv = {
    DB: db,
    TICKET_HMAC_KEY: HMAC_SECRET,
    MIN_SYNC_VERSION: "1",
    ALLOW_TEST_BOOTSTRAP: "true",
    now: () => clock,
    logSink: (entry) => logs.push(entry),
  };

  const fetchFn: FetchLike = async (input, init) => {
    const req = input instanceof Request ? input : new Request(String(input), init);
    return handler(req, env);
  };

  async function bootstrapDevice(accountId?: string, deviceLabel = "device") {
    const resp = await fetchFn("https://pwdmngr.local/api/test/bootstrap", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ accountId, deviceLabel }),
    });
    assert.equal(resp.status, 201);
    return (await resp.json()) as {
      accountId: string;
      deviceAuthId: string;
      token: string;
      passwordVersion: number;
      generation: number;
    };
  }

  function makeDevice(
    core: ClientCore,
    creds: { accountId: string; deviceAuthId: string; token: string },
    vaultKeyB64: string,
  ) {
    const store = new InMemoryAccountStore();
    const initialState: ClientState = {
      accountId: creds.accountId,
      deviceAuthId: creds.deviceAuthId,
      mode: "Locked",
      sessionEpoch: 1,
      generation: 1,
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
    const runtime = new VaultRuntime({
      core,
      store,
      apiBaseUrl: "https://pwdmngr.local",
      bearerToken: creds.token,
      initialState,
      fetchFn,
      now: () => clock,
    });
    runtime.unlockWithVaultKey(vaultKeyB64);
    return { runtime, store };
  }

  return {
    db,
    logs,
    clientCore,
    fetchFn,
    bootstrapDevice,
    makeDevice,
    setClock: (iso: string) => {
      clock = new Date(iso);
    },
  };
}

test("Two-device offline save -> reconnect delta pull + A5 reversed delivery", async () => {
  const h = await createTestHarness();
  try {
    const vkRes = h.clientCore.generateNewVaultKey();
    assert.equal(vkRes.ok, true);
    if (!vkRes.ok) throw new Error("unreachable");

    const laptopCreds = await h.bootstrapDevice(undefined, "laptop");
    const phoneCreds = await h.bootstrapDevice(laptopCreds.accountId, "phone");

    const laptop = h.makeDevice(h.clientCore, laptopCreds, vkRes.value);
    const phone = h.makeDevice(h.clientCore, phoneCreds, vkRes.value);

    const sharedEntryId = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa";
    const laptopOnlyId = "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb";
    const phoneOnlyId = "cccccccc-cccc-4ccc-8ccc-cccccccccccc";

    // Both go offline
    laptop.runtime.setOnline(false);
    phone.runtime.setOnline(false);

    // Laptop edits sharedEntry at 10:00 and adds laptopOnly
    laptop.runtime.saveEntry(
      sharedEntryId,
      "UpsertEntry",
      JSON.stringify({ title: "Laptop 10:00 Winner", note: "newer" }),
      "2026-06-01T10:00:00Z",
    );
    laptop.runtime.saveEntry(
      laptopOnlyId,
      "UpsertEntry",
      JSON.stringify({ title: "Laptop Entry 2" }),
      "2026-06-01T10:01:00Z",
    );
    await laptop.runtime.whenIdle();
    assert.equal(laptop.runtime.getState().outboxCount, 2);

    // Phone edits sharedEntry at 09:00 (OLDER!) and adds phoneOnly
    phone.runtime.saveEntry(
      sharedEntryId,
      "UpsertEntry",
      JSON.stringify({ title: "Phone 09:00 Loser", note: "older" }),
      "2026-06-01T09:00:00Z",
    );
    phone.runtime.saveEntry(
      phoneOnlyId,
      "UpsertEntry",
      JSON.stringify({ title: "Phone Entry 3" }),
      "2026-06-01T09:30:00Z",
    );
    await phone.runtime.whenIdle();
    assert.equal(phone.runtime.getState().outboxCount, 2);

    // Laptop reconnects at 11:00 and syncs first
    h.setClock("2026-06-01T11:00:00Z");
    laptop.runtime.setOnline(true);
    laptop.runtime.triggerSync();
    await laptop.runtime.whenIdle();
    assert.equal(laptop.runtime.getState().outboxCount, 0);
    assert.equal(laptop.runtime.getState().lastSeq, 2);

    // Phone reconnects at 12:00 (reversed delivery!) and syncs
    h.setClock("2026-06-01T12:00:00Z");
    phone.runtime.setOnline(true);
    phone.runtime.triggerSync();
    await phone.runtime.whenIdle();
    assert.equal(phone.runtime.getState().outboxCount, 0);
    assert.equal(phone.runtime.getState().lastSeq, 3);

    // Phone must have Laptop's 10:00 version for sharedEntry (A5!), plus all 3 entries
    const phoneEntries = await phone.runtime.decryptStoredEntries();
    assert.equal(phoneEntries.length, 3);
    const phoneShared = phoneEntries.find((e) => e.entryId === sharedEntryId);
    assert.equal(JSON.parse(phoneShared!.plaintextJson).title, "Laptop 10:00 Winner");

    // Laptop syncs again -> pulls ONLY delta seq > 2 (just Phone's Entry 3!)
    h.db.resetMeter();
    laptop.runtime.triggerSync();
    await laptop.runtime.whenIdle();
    assert.equal(laptop.runtime.getState().lastSeq, 3);
    const laptopEntries = await laptop.runtime.decryptStoredEntries();
    assert.equal(laptopEntries.length, 3);
    assert.ok(laptopEntries.some((e) => e.entryId === phoneOnlyId));
    // Status check (4 PKs) + pull (1 delta row) + auth (4 PKs) <= 12 rows read total!
    assert.ok(h.db.meter.rowsRead <= 12, `Expected O(delta) rowsRead, got ${h.db.meter.rowsRead}`);
  } finally {
    h.db.close();
  }
});

test("Interrupted restore BEFORE D1 commit -> A17 read-only + A22 automatic cancel", async () => {
  const h = await createTestHarness();
  try {
    const vkRes = h.clientCore.generateNewVaultKey();
    if (!vkRes.ok) throw new Error("unreachable");
    const creds = await h.bootstrapDevice(undefined, "laptop");
    const laptop = h.makeDevice(h.clientCore, creds, vkRes.value);

    // Save initial live entry on gen 1
    const liveId = "11111111-1111-4111-8111-111111111111";
    laptop.runtime.saveEntry(liveId, "UpsertEntry", JSON.stringify({ title: "Live Entry Gen 1" }));
    await laptop.runtime.whenIdle();
    assert.equal(laptop.runtime.getState().lastSeq, 1);

    // Run restore, dropping connection BEFORE /api/restore/activate reaches server
    const { ticket, signature } = await laptop.runtime.runStagedRestore(
      [
        {
          entryId: "22222222-2222-4222-8222-222222222222",
          opKind: "UpsertEntry",
          plaintextJson: JSON.stringify({ title: "Backup Replacement" }),
          editedAt: "2026-06-01T08:00:00Z",
        },
      ],
      { dropBeforeActivate: true },
    );

    // A17: Laptop must be in RestoreReadOnly and block edits, preserving gen 1 data
    assert.equal(laptop.runtime.getState().mode, "RestoreReadOnly");
    laptop.runtime.saveEntry(
      "33333333-3333-4333-8333-333333333333",
      "UpsertEntry",
      JSON.stringify({ title: "Should Be Blocked" }),
    );
    await laptop.runtime.whenIdle();
    assert.ok(laptop.runtime.notifications.includes("edits_blocked"));
    assert.equal((await laptop.runtime.decryptStoredEntries()).length, 1);

    // Reconnect & sync -> ResolvePendingOp triggers A22 automatic cancel + staged cleanup
    laptop.runtime.triggerSync();
    await laptop.runtime.whenIdle();
    assert.equal(laptop.runtime.getState().mode, "Unlocked");
    assert.equal(laptop.runtime.getState().generation, 1);
    assert.equal(laptop.runtime.getState().pendingOp ?? null, null);

    // Staged rows must be cleaned up, and a late activate retry must return AlreadyCancelled!
    const stagedLeft = h.db.raw
      .prepare("SELECT COUNT(*) AS cnt FROM restore_staged WHERE account_id = ?")
      .get(creds.accountId) as { cnt: number };
    assert.equal(stagedLeft.cnt, 0);

    const lateAct = await h.fetchFn("https://pwdmngr.local/api/restore/activate", {
      method: "POST",
      headers: {
        authorization: `Bearer ${creds.token}`,
        "content-type": "application/json",
      },
      body: JSON.stringify({ ticket, signature, expectedCount: 1 }),
    });
    assert.equal(lateAct.status, 200);
    const lateJson = (await lateAct.json()) as { outcome: string; reason: string };
    assert.equal(lateJson.outcome, "DefinitivelyNotCommitted");
    assert.equal(lateJson.reason, "already_cancelled");
  } finally {
    h.db.close();
  }
});

test("Interrupted restore AFTER D1 commit -> A17 read-only resolves Committed & both devices switch to gen 2", async () => {
  const h = await createTestHarness();
  try {
    const vkRes = h.clientCore.generateNewVaultKey();
    if (!vkRes.ok) throw new Error("unreachable");
    const laptopCreds = await h.bootstrapDevice(undefined, "laptop");
    const phoneCreds = await h.bootstrapDevice(laptopCreds.accountId, "phone");
    const laptop = h.makeDevice(h.clientCore, laptopCreds, vkRes.value);
    const phone = h.makeDevice(h.clientCore, phoneCreds, vkRes.value);

    // Both devices sync initial gen 1 entry
    const gen1Id = "11111111-1111-4111-8111-111111111111";
    laptop.runtime.saveEntry(gen1Id, "UpsertEntry", JSON.stringify({ title: "Old Gen 1" }));
    await laptop.runtime.whenIdle();
    phone.runtime.triggerSync();
    await phone.runtime.whenIdle();
    assert.equal((await phone.runtime.decryptStoredEntries()).length, 1);

    // Laptop runs restore; server COMMITS gen 2, but HTTP reply drops!
    const restoredA = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa";
    const restoredB = "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb";
    await laptop.runtime.runStagedRestore(
      [
        {
          entryId: restoredA,
          opKind: "UpsertEntry",
          plaintextJson: JSON.stringify({ title: "Restored Entry A" }),
          editedAt: "2026-05-01T10:00:00Z",
        },
        {
          entryId: restoredB,
          opKind: "UpsertEntry",
          plaintextJson: JSON.stringify({ title: "Restored Entry B" }),
          editedAt: "2026-05-01T10:01:00Z",
        },
      ],
      { dropReplyAfterActivate: true },
    );

    // A17: Laptop enters RestoreReadOnly and survives lock + unlock
    assert.equal(laptop.runtime.getState().mode, "RestoreReadOnly");
    laptop.runtime.lock();
    await laptop.runtime.whenIdle();
    laptop.runtime.unlockWithVaultKey(vkRes.value);
    assert.equal(laptop.runtime.getState().mode, "RestoreReadOnly");

    // Laptop reconnects & syncs -> ResolvePendingOp returns Committed(gen=2), wipes gen 1, pulls gen 2!
    laptop.runtime.triggerSync();
    await laptop.runtime.whenIdle();
    assert.equal(laptop.runtime.getState().mode, "Unlocked");
    assert.equal(laptop.runtime.getState().generation, 2);
    const laptopEntries = await laptop.runtime.decryptStoredEntries();
    assert.equal(laptopEntries.length, 2);
    assert.ok(laptopEntries.some((e) => e.entryId === restoredA));
    assert.ok(laptopEntries.some((e) => e.entryId === restoredB));

    // Phone (still on gen 1!) saves an offline edit and reconnects -> switches cleanly to gen 2!
    phone.runtime.setOnline(false);
    phone.runtime.saveEntry(
      "cccccccc-cccc-4ccc-8ccc-cccccccccccc",
      "UpsertEntry",
      JSON.stringify({ title: "Stale Gen 1 Offline Edit" }),
    );
    await phone.runtime.whenIdle();
    phone.runtime.setOnline(true);
    phone.runtime.triggerSync();
    await phone.runtime.whenIdle();
    assert.equal(phone.runtime.getState().generation, 2);
    const phoneEntries = await phone.runtime.decryptStoredEntries();
    assert.equal(phoneEntries.length, 2);
    assert.ok(!phoneEntries.some((e) => e.entryId === gen1Id));
  } finally {
    h.db.close();
  }
});

test("A18 concurrent edit during restore staging returns RevisionChanged and preserves staged data", async () => {
  const h = await createTestHarness();
  try {
    const vkRes = h.clientCore.generateNewVaultKey();
    if (!vkRes.ok) throw new Error("unreachable");
    const laptopCreds = await h.bootstrapDevice(undefined, "laptop");
    const phoneCreds = await h.bootstrapDevice(laptopCreds.accountId, "phone");
    const phone = h.makeDevice(h.clientCore, phoneCreds, vkRes.value);

    // Laptop mints restore ticket at contentRevision=0 and stages 1 entry
    const tResp = await h.fetchFn("https://pwdmngr.local/api/ops/ticket", {
      method: "POST",
      headers: { authorization: `Bearer ${laptopCreds.token}`, "content-type": "application/json" },
      body: JSON.stringify({ opKind: "Restore" }),
    });
    const { ticket, signature } = (await tResp.json()) as { ticket: unknown; signature: string };
    const sealed = h.clientCore.sealVaultEntry(
      vkRes.value,
      laptopCreds.accountId,
      2,
      "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa",
      "UpsertEntry",
      JSON.stringify({ title: "Staged" }),
    );
    if (!sealed.ok) throw new Error("unreachable");
    const stg = await h.fetchFn("https://pwdmngr.local/api/restore/stage", {
      method: "POST",
      headers: { authorization: `Bearer ${laptopCreds.token}`, "content-type": "application/json" },
      body: JSON.stringify({
        ticket,
        signature,
        entries: [
          {
            entryId: "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa",
            opKind: "UpsertEntry",
            isDeleted: false,
            editedAt: "2026-06-01T10:00:00Z",
            envelope: sealed.value,
          },
        ],
      }),
    });
    assert.equal(stg.status, 200);

    // Phone concurrently pushes a new edit (bumps content_revision from 0 -> 1)
    phone.runtime.saveEntry(
      "dddddddd-dddd-4ddd-8ddd-dddddddddddd",
      "UpsertEntry",
      JSON.stringify({ title: "Concurrent Phone Edit" }),
    );
    await phone.runtime.whenIdle();

    // Laptop activates -> must return 409 RevisionChanged(1), preserving staged row for re-confirm
    const act = await h.fetchFn("https://pwdmngr.local/api/restore/activate", {
      method: "POST",
      headers: { authorization: `Bearer ${laptopCreds.token}`, "content-type": "application/json" },
      body: JSON.stringify({ ticket, signature, expectedCount: 1 }),
    });
    assert.equal(act.status, 409);
    const body = (await act.json()) as { reason: string; currentContentRevision: number };
    assert.equal(body.reason, "revision_changed");
    assert.equal(body.currentContentRevision, 1);

    const stagedLeft = h.db.raw
      .prepare("SELECT COUNT(*) AS cnt FROM restore_staged WHERE account_id = ?")
      .get(laptopCreds.accountId) as { cnt: number };
    assert.equal(stagedLeft.cnt, 1, "staged data must remain intact for A18 re-confirmation");
  } finally {
    h.db.close();
  }
});

test("Cross-tenant isolation (identical entry_id), A20/A21 wipes, EXPLAIN index check, and R5 canary log hygiene", async () => {
  const h = await createTestHarness();
  try {
    const vkA = h.clientCore.generateNewVaultKey();
    const vkB = h.clientCore.generateNewVaultKey();
    if (!vkA.ok || !vkB.ok) throw new Error("unreachable");

    const acctA1 = await h.bootstrapDevice(undefined, "alice-laptop");
    const acctA2 = await h.bootstrapDevice(acctA1.accountId, "alice-phone");
    const acctB1 = await h.bootstrapDevice(undefined, "bob-laptop");

    const aliceLaptop = h.makeDevice(h.clientCore, acctA1, vkA.value);
    const alicePhone = h.makeDevice(h.clientCore, acctA2, vkA.value);
    const bobLaptop = h.makeDevice(h.clientCore, acctB1, vkB.value);

    const identicalEntryId = "eeeeeeee-eeee-4eee-8eee-eeeeeeeeeeee";
    const canaryA = "CANARY_SECRET_ALICE_999111";
    const canaryB = "CANARY_SECRET_BOB_888222";

    aliceLaptop.runtime.saveEntry(
      identicalEntryId,
      "UpsertEntry",
      JSON.stringify({ title: "Alice Vault", secret: canaryA }),
    );
    bobLaptop.runtime.saveEntry(
      identicalEntryId,
      "UpsertEntry",
      JSON.stringify({ title: "Bob Vault", secret: canaryB }),
    );
    await Promise.all([aliceLaptop.runtime.whenIdle(), bobLaptop.runtime.whenIdle()]);

    // Alice and Bob each see ONLY their own entry despite identical entry_id
    alicePhone.runtime.triggerSync();
    await alicePhone.runtime.whenIdle();
    const aliceEntries = await alicePhone.runtime.decryptStoredEntries();
    const bobEntries = await bobLaptop.runtime.decryptStoredEntries();
    assert.equal(aliceEntries.length, 1);
    assert.equal(bobEntries.length, 1);
    assert.equal(JSON.parse(aliceEntries[0].plaintextJson).secret, canaryA);
    assert.equal(JSON.parse(bobEntries[0].plaintextJson).secret, canaryB);

    // Cross-tenant op_ticket misuse rejected (Alice's ticket presented with Bob's token -> 403)
    const aliceTicketResp = await h.fetchFn("https://pwdmngr.local/api/ops/ticket", {
      method: "POST",
      headers: { authorization: `Bearer ${acctA1.token}`, "content-type": "application/json" },
      body: JSON.stringify({ opKind: "Restore" }),
    });
    const aliceTicket = await aliceTicketResp.json();
    const crossResolve = await h.fetchFn("https://pwdmngr.local/api/ops/resolve", {
      method: "POST",
      headers: { authorization: `Bearer ${acctB1.token}`, "content-type": "application/json" },
      body: JSON.stringify(aliceTicket),
    });
    assert.equal(crossResolve.status, 403);

    // A21: Revoke Alice's phone -> phone wipes on status poll; Alice's laptop stays active
    await h.fetchFn("https://pwdmngr.local/api/test/admin-action", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        action: "revoke_device",
        accountId: acctA1.accountId,
        deviceAuthId: acctA2.deviceAuthId,
      }),
    });
    alicePhone.runtime.triggerSync();
    await alicePhone.runtime.whenIdle();
    assert.equal(alicePhone.store.wiped, true);
    assert.equal(alicePhone.runtime.isUnlockedInMemory(), false);

    aliceLaptop.runtime.triggerSync();
    await aliceLaptop.runtime.whenIdle();
    assert.equal(aliceLaptop.store.wiped, false);

    // A20: Delete Bob's account -> Bob's laptop wipes even though account & device rows are gone!
    await h.fetchFn("https://pwdmngr.local/api/test/admin-action", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ action: "delete_account", accountId: acctB1.accountId }),
    });
    bobLaptop.runtime.triggerSync();
    await bobLaptop.runtime.whenIdle();
    assert.equal(bobLaptop.store.wiped, true);

    // Verify EXPLAIN QUERY PLAN for delta pull uses idx_vault_entries_pull (never full SCAN!)
    const plan = h.db.explainQueryPlan(
      `SELECT entry_id, op_kind, is_deleted, change_seq, edited_at, nonce, ciphertext
       FROM vault_entries
       WHERE account_id = ? AND generation = ? AND change_seq > ?
       ORDER BY change_seq ASC LIMIT ?`,
      [acctA1.accountId, 1, 0, 100],
    );
    assert.ok(
      plan.some((line) => line.includes("idx_vault_entries_pull") && !line.includes("SCAN")),
      `Expected indexed SEARCH on idx_vault_entries_pull, got: ${JSON.stringify(plan)}`,
    );

    // R5 Log Hygiene: verify ZERO secrets, tokens, or tenant/entry identifiers appear in any log!
    const allLogsText = JSON.stringify(h.logs);
    const forbiddenCanaries = [
      canaryA,
      canaryB,
      acctA1.accountId,
      acctA2.deviceAuthId,
      acctB1.accountId,
      acctA1.token,
      acctB1.token,
      identicalEntryId,
      "Alice Vault",
      "Bob Vault",
    ];
    for (const c of forbiddenCanaries) {
      assert.ok(!allLogsText.includes(c), `R5 LOG LEAK DETECTED: found forbidden value in logs!`);
    }
    assert.ok(h.logs.length > 10, "expected operational log lines to be captured");
  } finally {
    h.db.close();
  }
});

test("GET /api/health exposes non-secret allowTestBootstrap flag matching ALLOW_TEST_BOOTSTRAP env", async () => {
  const db = new SqliteD1Database(":memory:");
  db.applyMigrationFile(migrationPath);
  try {
    const workerCore = await loadWorkerCore(workerWasmBytes);
    const handler = createWorkerHandler(async () => workerCore);

    const makeEnv = (allow?: string): WorkerEnv => ({
      DB: db,
      TICKET_HMAC_KEY: HMAC_SECRET,
      MIN_SYNC_VERSION: "1",
      ...(allow !== undefined ? { ALLOW_TEST_BOOTSTRAP: allow } : {}),
    });

    const stagingResp = await handler(new Request("https://pwdmngr.local/api/health"), makeEnv("true"));
    assert.equal(stagingResp.status, 200);
    const stagingBody = (await stagingResp.json()) as { ok: boolean; allowTestBootstrap: boolean };
    assert.equal(stagingBody.ok, true);
    assert.equal(stagingBody.allowTestBootstrap, true);

    const prodResp = await handler(new Request("https://pwdmngr.local/api/health"), makeEnv("false"));
    assert.equal(prodResp.status, 200);
    const prodBody = (await prodResp.json()) as { ok: boolean; allowTestBootstrap: boolean };
    assert.equal(prodBody.ok, true);
    assert.equal(prodBody.allowTestBootstrap, false);

    const defaultResp = await handler(new Request("https://pwdmngr.local/api/health"), makeEnv(undefined));
    assert.equal(defaultResp.status, 200);
    const defaultBody = (await defaultResp.json()) as { ok: boolean; allowTestBootstrap: boolean };
    assert.equal(defaultBody.ok, true);
    assert.equal(defaultBody.allowTestBootstrap, false);
  } finally {
    db.close();
  }
});
