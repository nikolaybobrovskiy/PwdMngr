import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

import {
  loadClientCore,
  type Base64Bytes,
  type ClientCore,
  type ClientState,
  type vault_domain_DraftPayload,
  type vault_domain_VaultEntryPayload,
} from "../generated/ak0/ClientCore/ClientCore.ts";
import { loadWorkerCore } from "../generated/ak0/WorkerCore/WorkerCore.ts";
import { InMemoryAccountStore } from "../web/src/adapters/idb.ts";
import { CameraSafetyGuard, SingleAccountProfileGuard } from "../web/src/adapters/profile.ts";
import { InMemoryTabLockBroker } from "../web/src/adapters/tabLock.ts";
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

async function createTestHarness(initialNow = "2026-07-01T10:00:00Z") {
  let currentNow = new Date(initialNow);
  const db = new SqliteD1Database(":memory:");
  db.applyMigrationFile(migrationPath);
  const workerCore = await loadWorkerCore(workerWasmBytes);
  const clientCore = await loadClientCore(clientWasmBytes);
  const logs: PrivacySafeLogEntry[] = [];

  const env: WorkerEnv = {
    DB: db,
    TICKET_HMAC_KEY: "slice1b-synthetic-hmac-secret-0123456789",
    MIN_SYNC_VERSION: "1",
    ALLOW_TEST_BOOTSTRAP: "true",
    now: () => currentNow,
    logSink: (entry) => logs.push(entry),
  };
  const appOutage = { enabled: false };
  const handler = createWorkerHandler(async () => workerCore);
  const fetchFn: FetchLike = async (input, init) => {
    if (appOutage.enabled) {
      return new Response(JSON.stringify({ code: "SERVICE_UNAVAILABLE" }), {
        status: 503,
        headers: { "content-type": "application/json" },
      });
    }
    const req = input instanceof Request ? input : new Request(String(input), init);
    return handler(req, env);
  };

  async function bootstrapDevice(
    label: string,
    vaultKeyB64?: Base64Bytes,
    existingAccountId?: string,
  ) {
    const resp = await fetchFn("https://pwdmngr.test/api/test/bootstrap", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ accountId: existingAccountId, deviceLabel: label }),
    });
    assert.equal(resp.status, 201);
    const data = (await resp.json()) as {
      accountId: string;
      deviceAuthId: string;
      token: string;
    };
    const vk = vaultKeyB64 ?? (() => {
      const r = clientCore.generateNewVaultKey();
      assert.equal(r.ok, true);
      if (!r.ok) throw new Error("rng failed");
      return r.value;
    })();
    const store = new InMemoryAccountStore();
    const initialState: ClientState = {
      accountId: data.accountId,
      deviceAuthId: data.deviceAuthId,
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
    const rt = new VaultRuntime({
      core: clientCore,
      store,
      apiBaseUrl: "https://pwdmngr.test",
      bearerToken: data.token,
      initialState,
      fetchFn,
      now: () => currentNow,
    });
    rt.unlockWithVaultKey(vk);
    await rt.hydrateUnlockedCache();
    return { rt, store, accountId: data.accountId, deviceAuthId: data.deviceAuthId, vaultKeyB64: vk, token: data.token };
  }

  return {
    db,
    clientCore,
    fetchFn,
    logs,
    bootstrapDevice,
    setNow(isoOrMs: string | number) {
      currentNow = new Date(isoOrMs);
    },
    advanceMs(ms: number) {
      currentNow = new Date(currentNow.getTime() + ms);
    },
    getNowMs() {
      return currentNow.getTime();
    },
    setServerOutage(on: boolean) {
      appOutage.enabled = on;
    },
    close() {
      db.close();
    },
  };
}

function makeDraft(
  core: ClientCore,
  entry: vault_domain_VaultEntryPayload,
  opts?: { draftId?: string; targetEntryId?: string | null; baseServerVersion?: number; updatedAt?: string },
): vault_domain_DraftPayload {
  const idRes = core.generateNewUuid();
  assert.equal(idRes.ok, true);
  if (!idRes.ok) throw new Error("uuid failed");
  return {
    draftId: opts?.draftId ?? idRes.value,
    targetEntryId: opts?.targetEntryId ?? null,
    baseServerVersion: opts?.baseServerVersion ?? 0,
    updatedAt: opts?.updatedAt ?? "2026-07-01T10:00:00Z",
    entry,
  };
}

test("Detail favorite: offline toggle preserves linked draft, guards stale writes and syncs only the saved entry", async () => {
  const h = await createTestHarness();
  try {
    const a = await h.bootstrapDevice("favorite A");
    const b = await h.bootstrapDevice("favorite B", a.vaultKeyB64, a.accountId);
    a.rt.setOnline(false);
    const draft = makeDraft(h.clientCore, {
      schemaVersion: 1, entryType: "SimpleNote", title: "Saved", favorite: false, simpleNote: { body: "Original" },
    });
    assert.ok((await a.rt.saveLocalDraft(draft)).ok);
    const created = await a.rt.saveDraftEntry({ draft });
    if (!created.ok) throw new Error("creation failed");
    const id = created.entryId;
    const pending = makeDraft(h.clientCore, { ...draft.entry, title: "Unsaved" }, { targetEntryId: id });
    assert.ok((await a.rt.saveLocalDraft(pending)).ok);
    const before = await a.store.listDrafts();
    const commits = a.store.commitGuardedLocalSave.bind(a.store);
    const toggle = (value: boolean) => a.rt.setEntryFavorite(id, value);
    let active = true;
    a.store.commitGuardedLocalSave = async (op, guard) => {
      active = false;
      return commits(op, guard);
    };
    try { assert.deepEqual(await a.rt.setEntryFavorite(id, true, () => active), { ok: false, code: "edits_blocked" }); }
    finally { a.store.commitGuardedLocalSave = commits; }
    assert.equal((await a.store.readOutbox(10)).length, 1);
    a.store.commitGuardedLocalSave = async () => { throw new DOMException("full", "QuotaExceededError"); };
    try { assert.deepEqual(await toggle(true), { ok: false, code: "local_storage_error" }); }
    finally { a.store.commitGuardedLocalSave = commits; }
    assert.equal(a.rt.searchVault({ favoritesOnly: true }).items.length, 0);
    assert.ok((await toggle(true)).ok);
    assert.equal(a.rt.searchVault({ favoritesOnly: true }).items.length, 1);
    assert.ok((await toggle(true)).ok);
    assert.equal((await a.store.readOutbox(10)).length, 2, "idempotent repeat must not enqueue another write");
    // A competing unsynced save can reuse both the server version and the clock tick.
    const newer = { ...draft.entry, title: "Newer", favorite: true };
    a.store.commitGuardedLocalSave = async (op, guard) => {
      const sealed = h.clientCore.sealVaultEntry(a.vaultKeyB64, a.accountId, op.generation, id, "UpsertEntry", JSON.stringify(newer));
      if (!sealed.ok) throw new Error("fixture encryption failed");
      await commits({ ...op, opId: crypto.randomUUID(), envelope: sealed.value }, {});
      return commits(op, guard);
    };
    try { assert.deepEqual(await toggle(false), { ok: false, code: "entry_changed" }); }
    finally { a.store.commitGuardedLocalSave = commits; }
    await a.rt.hydrateUnlockedCache();
    assert.equal((await a.rt.openEntryDetail(id))?.entry.payload.title, "Newer");
    assert.ok((await toggle(false)).ok);
    assert.ok((await toggle(true)).ok);
    assert.deepEqual(await a.store.listDrafts(), before);
    a.rt.setOnline(true);
    a.rt.triggerSyncNow();
    await a.rt.whenIdle();
    b.rt.triggerSyncNow();
    await b.rt.whenIdle();
    const peer = await b.rt.openEntryDetail(id);
    assert.equal(peer?.entry.payload.title, "Newer");
    assert.equal(peer?.entry.payload.favorite, true);
    assert.equal(peer?.draft, null);
    assert.deepEqual(await a.store.listDrafts(), before);
    a.rt.lock();
    assert.deepEqual(await toggle(false), { ok: false, code: "vault_locked" });
  } finally { h.close(); }
});

for (const kind of ["WebsiteLogin", "Password"] as const) {
  test(`B8 history: ${kind} keeps the two replaced values atomically, through sync and backups`, async () => {
    const h = await createTestHarness();
    try {
      const a = await h.bootstrapDevice("history A");
      const b = await h.bootstrapDevice("history B", a.vaultKeyB64, a.accountId);
      a.rt.setOnline(false);
      const field = kind === "Password" ? "password" : "website";
      const values = Array.from({ length: 4 }, () => crypto.randomUUID());
      const payload = (value: string): vault_domain_VaultEntryPayload => ({
        schemaVersion: 1, entryType: kind, title: "Offline login", favorite: false,
        ...(kind === "Password" ? { password: { username: "", notes: "", password: value } }
          : { website: { url: "", username: "", email: "", notes: "", password: value } }),
      });
      const initial = makeDraft(h.clientCore, payload(values[0]));
      assert.equal((await a.rt.saveLocalDraft(initial)).ok, true);
      const create = await a.rt.saveDraftEntry({ draft: initial });
      if (!create.ok) throw new Error("creation failed");
      const id = create.entryId;
      const read = async (dev = a) => {
        const detail = await dev.rt.openEntryDetail(id);
        if (!detail) throw new Error("missing saved entry");
        return detail.entry;
      };
      const history = (p: vault_domain_VaultEntryPayload) => p[field]?.passwordHistory ?? [];
      assert.equal(history((await read()).payload).length, 0);
      const changes: string[] = [];
      for (let index = 1; index <= 3; index++) {
        const saved = await read();
        // A form or an old client can omit history. The saved version, not the draft, owns it.
        const draft = makeDraft(h.clientCore, payload(values[index]), {
          targetEntryId: id, baseServerVersion: saved.changeSeq,
        });
        assert.equal((await a.rt.saveLocalDraft(draft)).ok, true);
        assert.equal(history((await read()).payload).length, Math.min(2, index - 1));
        if (index === 2) {
          const original = a.store.commitGuardedLocalSave;
          a.store.commitGuardedLocalSave = async () => { throw new DOMException("full", "QuotaExceededError"); };
          try {
            assert.equal((await a.rt.saveDraftEntry({ draft })).ok, false);
          } finally {
            a.store.commitGuardedLocalSave = original;
          }
          assert.equal(history((await read()).payload).length, 1);
          assert.equal((await read()).payload[field]?.password === values[1], true);
        }
        h.advanceMs(60_000);
        const at = new Date(h.getNowMs()).toISOString().replace(".000Z", "Z");
        changes.push(at);
        assert.ok((await a.rt.saveDraftEntry({ draft, nowUtc: at })).ok);
        const next = history((await read()).payload);
        assert.equal(next.length, Math.min(2, index), "retain changed values only after a committed save");
        assert.equal(next[0].value === values[index - 1], true);
        assert.equal(Date.parse(next[0].replacedAt), Date.parse(at));
      }
      const latest = await read();
      const unchanged = makeDraft(h.clientCore, { ...payload(values[3]), title: "Renamed" }, {
        targetEntryId: id, baseServerVersion: latest.changeSeq,
      });
      h.advanceMs(60_000);
      assert.ok((await a.rt.saveLocalDraft(unchanged)).ok);
      assert.ok((await a.rt.saveDraftEntry({ draft: unchanged })).ok);
      function check(p: vault_domain_VaultEntryPayload) {
        const prev = history(p);
        assert.equal(prev.length, 2);
        assert.ok(prev[0].value === values[2] && prev[1].value === values[1]);
        assert.deepEqual(prev.map(x => Date.parse(x.replacedAt)), [Date.parse(changes[2]), Date.parse(changes[1])]);
      }
      check((await read()).payload);
      assert.equal(a.rt.searchVault({ searchText: values[2] }).items.length, 0);
      assert.ok(!JSON.stringify(await a.store.readOutbox(30)).includes(values[2]));
      assert.ok(!JSON.stringify(await a.rt.getDiagnosticsSnapshot()).includes(values[2]));
      const plain = a.rt.exportPlaintextBackup({ freshAuthVerified: true, plaintextWarningAccepted: true });
      if (!plain.ok) throw new Error("plaintext export failed");
      const restored = await a.rt.validateBackupOffline({ fileJson: plain.exported.fileJson });
      if (!restored.ok) throw new Error("plaintext validation failed");
      check(restored.backup.entries[0].payload);
      const reencoded = h.clientCore.validateAndEncodeVaultEntry(restored.backup.entries[0].payload, {}, restored.backup.entries[0].payload);
      if (!reencoded.ok) throw new Error("restore staging rejected a valid entry");
      check(JSON.parse(reencoded.value));
      const invalid = JSON.parse(plain.exported.fileJson);
      const prev = invalid.entries[0].payload[field].passwordHistory;
      prev.push(prev[0]);
      assert.equal(h.clientCore.validateVaultBackupPlaintext(JSON.stringify(invalid)).ok, false);
      const key = h.clientCore.generateNewVaultKey(), salt = h.clientCore.generateNewKdfSalt();
      if (!key.ok || !salt.ok) throw new Error("fixture initialization failed");
      const enc = h.clientCore.exportVaultBackupEncrypted([await read()], [], [], 1, 0, 0, changes[2], key.value, salt.value, 32768, 3, 1);
      if (!enc.ok) throw new Error("encrypted export failed");
      assert.ok(!enc.value.fileJson.includes(values[2]));
      const opened = h.clientCore.validateVaultBackupEncrypted(enc.value.fileJson, key.value);
      if (!opened.ok) throw new Error("encrypted validation failed");
      check(opened.value.entries[0].payload);
      a.rt.setOnline(true);
      a.rt.triggerSyncNow();
      await a.rt.whenIdle();
      b.rt.triggerSyncNow();
      await b.rt.whenIdle();
      check((await read(b)).payload);
      b.rt.lock();
      assert.equal(await b.rt.openEntryDetail(id), null);
      b.rt.unlockWithVaultKey(b.vaultKeyB64);
      await b.rt.hydrateUnlockedCache();
      check((await read(b)).payload);
      assert.ok(!JSON.stringify(h.logs).includes(values[2]));
    } finally { h.close(); }
  });
}

test("B8 history: website without a password, clearing and restoring a value, imported v1 and stale draft fields", async () => {
  const h = await createTestHarness();
  try {
    const dev = await h.bootstrapDevice("history C");
    dev.rt.setOnline(false);
    const first = crypto.randomUUID();
    const other = crypto.randomUUID();
    let target: string | null = null;
    for (const [value, expected] of [["", 0], [first, 0], ["", 1], [other, 1]] as const) {
      const draft = makeDraft(h.clientCore, {
        schemaVersion: 1, entryType: "WebsiteLogin", title: "Optional field", favorite: false,
        website: { url: "", username: "", email: "", notes: "", password: value,
          passwordHistory: [{ value: crypto.randomUUID(), replacedAt: "2025-01-01T00:00:00Z" }] },
      }, { targetEntryId: target });
      assert.ok((await dev.rt.saveLocalDraft(draft)).ok);
      const result = await dev.rt.saveDraftEntry({ draft });
      if (!result.ok) throw new Error("save failed");
      target = result.entryId;
      const entry = await dev.rt.openEntryDetail(target);
      if (!entry) throw new Error("entry missing");
      const records = entry.entry.payload.website?.passwordHistory ?? [];
      assert.equal(records.length, expected);
      if (expected) assert.ok(records[0].value === first);
      if (!expected) {
        const snapshot = dev.rt.exportPlaintextBackup({ freshAuthVerified: true, plaintextWarningAccepted: true });
        if (!snapshot.ok) throw new Error("export failed");
        assert.ok(!snapshot.exported.fileJson.includes("passwordHistory"));
        assert.ok((await dev.rt.validateBackupOffline({ fileJson: snapshot.exported.fileJson })).ok);
      }
      h.advanceMs(1000);
    }
  } finally { h.close(); }
});

test("Slice 1B: All 7 entry types + A16 bank rename/archive/restore & offline card-link race + safe URL", async () => {
  const h = await createTestHarness();
  try {
    const devA = await h.bootstrapDevice("phone-A");
    const devB = await h.bootstrapDevice("laptop-B", devA.vaultKeyB64, devA.accountId);

    // 1. Create two personal banks on Device A (EN & RU incl. Ё)
    const b1 = await devA.rt.saveBank({ name: "Сбер Ёлка", archived: false });
    assert.equal(b1.ok, true);
    if (!b1.ok) throw new Error("bank1 failed");
    const b2 = await devA.rt.saveBank({ name: "Alpha Synthetic Bank", archived: false });
    assert.equal(b2.ok, true);
    if (!b2.ok) throw new Error("bank2 failed");

    // 2. Save all 7 entry types via draft-save pipeline
    const entries: vault_domain_VaultEntryPayload[] = [
      {
        schemaVersion: 1,
        entryType: "WebsiteLogin",
        title: "Family Cloud Portal",
        favorite: true,
        website: {
          url: "https://portal.example.org/signin?token=secretquery",
          username: "nikolay_demo",
          email: "demo.member@example.org",
          password: "LoginSecretPass#99!",
          notes: "PrivateRecoveryHintWord",
        },
      },
      {
        schemaVersion: 1,
        entryType: "PaymentCard",
        title: "Daily Debit Card",
        favorite: false,
        card: {
          bankId: b1.bankId,
          cardholder: "IVAN IVANOV",
          cardNumber: "4000 1234 5678 4242",
          expiration: "12/29",
          cvv: "987",
          pin: "4321",
          notes: "CardPrivateMemo",
        },
      },
      {
        schemaVersion: 1,
        entryType: "Password",
        title: "Home Router WiFi",
        favorite: false,
        password: {
          username: "router_admin",
          password: "RouterUltraSecret#77",
          notes: "RouterNoteHidden",
        },
      },
      {
        schemaVersion: 1,
        entryType: "SecureNote",
        title: "Safe Combination Title",
        favorite: true,
        secureNote: {
          body: "TopSecretVaultComboWord999",
        },
      },
      {
        schemaVersion: 1,
        entryType: "Code",
        title: "Building Entrance",
        favorite: false,
        code: {
          code: "7744#88",
          notes: "CodePrivateNote",
        },
      },
      {
        schemaVersion: 1,
        entryType: "Passport",
        title: "Foreign Passport Ёжик",
        favorite: false,
        passport: {
          number: "75 9998881",
          passportType: "P",
          issuingCountry: "RUS",
          issuingAuthority: "MVD 77001",
          issuingAuthorityCode: "770-001",
          issueDate: "2022-03-10",
          expirationDate: "2032-03-10",
          placeOfBirth: "MOSCOW",
        },
      },
      {
        schemaVersion: 1,
        entryType: "SimpleNote",
        title: "Список покупок",
        favorite: false,
        simpleNote: {
          body: "Купить молоко и свежий хлеб в Ёлочке рядом с домом",
        },
      },
    ];

    const savedIds: string[] = [];
    for (const payload of entries) {
      const draft = makeDraft(h.clientCore, payload);
      await devA.rt.saveLocalDraft(draft);
      const res = await devA.rt.saveDraftEntry({ draft });
      assert.equal(res.ok, true, `Failed to save ${payload.entryType}`);
      if (!res.ok) throw new Error("save failed");
      savedIds.push(res.entryId);
    }

    // Sync Device A -> Server -> Device B
    devA.rt.triggerSyncNow();
    await devA.rt.whenIdle();
    devB.rt.triggerSyncNow();
    await devB.rt.whenIdle();
    await devB.rt.hydrateUnlockedCache();

    // Verify all 7 entries & both banks synced to Device B cleanly
    const searchAllB = devB.rt.searchVault({});
    assert.equal(searchAllB.items.length, 7);
    assert.equal(devB.rt.listManagedBanks().length, 2);

    // 3. A16 Bank Rename: updates linked PaymentCard display & search WITHOUT rewriting card record!
    const cardId = savedIds[1];
    const cardBeforeRename = await devB.rt.openEntryDetail(cardId);
    assert.ok(cardBeforeRename);
    assert.equal(cardBeforeRename.bankName, "Сбер Ёлка");
    const cardSeqBefore = cardBeforeRename.entry.changeSeq;

    h.advanceMs(2_000);
    const ren = await devB.rt.saveBank({ bankId: b1.bankId, name: "Сбер Новый", archived: false });
    assert.equal(ren.ok, true);
    const cardAfterRename = await devB.rt.openEntryDetail(cardId);
    assert.ok(cardAfterRename);
    assert.equal(cardAfterRename.bankName, "Сбер Новый");
    assert.equal(cardAfterRename.entry.changeSeq, cardSeqBefore, "card record must NOT be rewritten on bank rename");
    assert.equal(devB.rt.searchVault({ searchText: "сбер новый" }).items.length, 1);

    // 4. A16 Bank Archive & Restore: hidden from new card choices, rejected on new cards, kept on linked card!
    h.advanceMs(2_000);
    await devB.rt.saveBank({ bankId: b1.bankId, name: "Сбер Новый", archived: true });
    const newCardChoices = devB.rt.listSelectableBanks(null);
    assert.equal(newCardChoices.some((c) => c.bankId === b1.bankId), false, "archived bank hidden from new card choices");
    const linkedCardChoices = devB.rt.listSelectableBanks(b1.bankId);
    assert.equal(
      linkedCardChoices.some((c) => c.bankId === b1.bankId && c.archived && !c.selectable),
      true,
      "linked card still displays archived bank",
    );

    // Attempting to save a BRAND NEW card linked to archived bank fails with bank_archived
    const badNewCard = makeDraft(h.clientCore, {
      schemaVersion: 1,
      entryType: "PaymentCard",
      title: "New Card Archived Bank",
      favorite: false,
      card: { bankId: b1.bankId, cardholder: "", cardNumber: "1111 2222 3333 4444", expiration: "", cvv: "", pin: "", notes: "" },
    });
    const badRes = await devB.rt.saveDraftEntry({ draft: badNewCard });
    assert.equal(badRes.ok, false);
    assert.ok("decision" in badRes && badRes.decision.kind === "Rejected" && badRes.decision.code === "bank_archived");

    // Editing EXISTING linked card while keeping its archived bank succeeds (A16)
    const editLinked = makeDraft(
      h.clientCore,
      {
        ...cardAfterRename.entry.payload,
        title: "Daily Debit Card Updated",
      },
      { draftId: cardId, targetEntryId: cardId, baseServerVersion: cardSeqBefore },
    );
    await devB.rt.saveLocalDraft(editLinked);
    const keepLinkedRes = await devB.rt.saveDraftEntry({ draft: editLinked });
    assert.equal(keepLinkedRes.ok, true, "existing linked card may keep its archived bank");

    // Restore archived bank -> selectable again!
    h.advanceMs(2_000);
    await devB.rt.saveBank({ bankId: b1.bankId, name: "Сбер Новый", archived: false });
    assert.equal(devB.rt.listSelectableBanks(null).some((c) => c.bankId === b1.bankId), true);

    // 5. A16 Offline Card Link Race: Device A archives Bank 2 offline while Device B links a card to Bank 2 offline
    devA.rt.setOnline(false);
    devB.rt.setOnline(false);
    h.advanceMs(2_000);
    await devA.rt.saveBank({ bankId: b2.bankId, name: "Alpha Synthetic Bank", archived: true });
    const raceCardDraft = makeDraft(h.clientCore, {
      schemaVersion: 1,
      entryType: "PaymentCard",
      title: "Offline Linked Card",
      favorite: false,
      card: { bankId: b2.bankId, cardholder: "TEST", cardNumber: "5555 6666 7777 8888", expiration: "01/30", cvv: "123", pin: "0000", notes: "" },
    });
    await devB.rt.saveLocalDraft(raceCardDraft);
    const raceCardSaved = await devB.rt.saveDraftEntry({ draft: raceCardDraft });
    assert.equal(raceCardSaved.ok, true);
    if (!raceCardSaved.ok) throw new Error("offline card save failed");

    devA.rt.setOnline(true);
    devB.rt.setOnline(true);
    devA.rt.triggerSyncNow();
    await devA.rt.whenIdle();
    devB.rt.triggerSyncNow();
    await devB.rt.whenIdle();
    devA.rt.triggerSyncNow();
    await devA.rt.whenIdle();

    const raceDetailOnA = await devA.rt.openEntryDetail(raceCardSaved.entryId);
    assert.ok(raceDetailOnA);
    assert.equal(raceDetailOnA.bankName, "Alpha Synthetic Bank");
    assert.equal(raceDetailOnA.bankArchived, true, "offline race card displays archived bank cleanly");

    // 6. Safe URL validation (http/https only; rejects javascript:, data:, file:)
    assert.equal(h.clientCore.validateSafeUrl("https://portal.example.org/login"), "https://portal.example.org/login");
    assert.equal(h.clientCore.validateSafeUrl("example.com/vault"), "https://example.com/vault");
    assert.equal(h.clientCore.validateSafeUrl("javascript:alert(1)"), null);
    assert.equal(h.clientCore.validateSafeUrl("data:text/html,<script>1</script>"), null);
    assert.equal(h.clientCore.validateSafeUrl("file:///etc/passwd"), null);
    assert.equal(h.clientCore.validateSafeUrl("https://bad host.com"), null);
  } finally {
    h.close();
  }
});

test("Slice 1B: In-WASM EN/RU search index, strict secret exclusion, favorites-first O(N log N) sort & recents", async () => {
  const h = await createTestHarness();
  try {
    const dev = await h.bootstrapDevice("search-dev");
    dev.rt.setOnline(false);

    const bRes = await dev.rt.saveBank({ name: "Тинькофф Ёлка", archived: false });
    assert.equal(bRes.ok, true);
    if (!bRes.ok) throw new Error("bank failed");

    const add = async (payload: vault_domain_VaultEntryPayload) => {
      const d = makeDraft(h.clientCore, payload);
      const r = await dev.rt.saveDraftEntry({ draft: d });
      assert.equal(r.ok, true);
      if (!r.ok) throw new Error("save failed");
      return r.entryId;
    };

    const loginId = await add({
      schemaVersion: 1,
      entryType: "WebsiteLogin",
      title: "Zebra Login",
      favorite: true,
      website: {
        url: "https://mail.family-demo.example/auth?secret_param=LEAK_URL_QUERY",
        username: "ivan_petrov",
        email: "ivan@family-demo.example",
        password: "NEVER_MATCH_THIS_PASSWORD",
        notes: "NEVER_MATCH_LOGIN_NOTES",
      },
    });
    const cardId = await add({
      schemaVersion: 1,
      entryType: "PaymentCard",
      title: "Apple Pay Card",
      favorite: false,
      card: {
        bankId: bRes.bankId,
        cardholder: "SECRET_HOLDER_NAME",
        cardNumber: "4111 2222 3333 9876",
        expiration: "09/28",
        cvv: "654",
        pin: "7890",
        notes: "NEVER_MATCH_CARD_NOTES",
      },
    });
    const secureNoteId = await add({
      schemaVersion: 1,
      entryType: "SecureNote",
      title: "Alpha Secure Note",
      favorite: true,
      secureNote: { body: "NEVER_MATCH_SECURE_NOTE_BODY_XYZ" },
    });
    const codeId = await add({
      schemaVersion: 1,
      entryType: "Code",
      title: "Door Code",
      favorite: false,
      code: { code: "99887766", notes: "NEVER_MATCH_CODE_NOTES" },
    });
    const passportId = await add({
      schemaVersion: 1,
      entryType: "Passport",
      title: "Internal Passport",
      favorite: false,
      passport: {
        number: "4509 112233",
        passportType: "RF",
        issuingCountry: "RUS",
        issuingAuthority: "UFMS",
        issuingAuthorityCode: "770-099",
        issueDate: "2020-01-01",
        expirationDate: "",
        placeOfBirth: "KAZAN",
      },
    });
    const passwordId = await add({
      schemaVersion: 1,
      entryType: "Password",
      title: "Router Admin",
      favorite: false,
      password: {
        username: "admin_user",
        password: "NEVER_MATCH_ROUTER_PASSWORD",
        notes: "Чердак этаж 2, заметка про Ёж\nДополнительная строка в конце",
      },
    });
    const simpleNoteId = await add({
      schemaVersion: 1,
      entryType: "SimpleNote",
      title: "Рецепт пирога",
      favorite: false,
      simpleNote: { body: "Мука, яблоки, сахар и корица Ёлка" },
    });

    // 1. Positive matches across ALL allowed fields (EN + RU + multi-token + last 4 digits + entry notes/SecureNote body)
    assert.equal(dev.rt.searchVault({ searchText: "mail.family-demo.example" }).items[0]?.entryId, loginId);
    assert.equal(dev.rt.searchVault({ searchText: "ivan_petrov" }).items[0]?.entryId, loginId);
    assert.equal(dev.rt.searchVault({ searchText: "ivan@family-demo" }).items[0]?.entryId, loginId);
    assert.equal(dev.rt.searchVault({ searchText: "тинькофф 9876" }).items[0]?.entryId, cardId);
    assert.equal(dev.rt.searchVault({ searchText: "ЁЛКА 9876" }).items[0]?.entryId, cardId);
    assert.equal(dev.rt.searchVault({ searchText: "яблоки корица" }).items[0]?.entryId, simpleNoteId);
    assert.equal(dev.rt.searchVault({ searchText: "alpha secure" }).items[0]?.entryId, secureNoteId);
    assert.equal(dev.rt.searchVault({ searchText: "never_match_login_notes" }).items[0]?.entryId, loginId);
    assert.equal(dev.rt.searchVault({ searchText: "never_match_card_notes" }).items[0]?.entryId, cardId);
    assert.equal(dev.rt.searchVault({ searchText: "never_match_secure_note_body_xyz" }).items[0]?.entryId, secureNoteId);
    assert.equal(dev.rt.searchVault({ searchText: "never_match_code_notes" }).items[0]?.entryId, codeId);
    assert.equal(dev.rt.searchVault({ searchText: "ёж дополнительная" }).items[0]?.entryId, passwordId);
    assert.equal(dev.rt.searchVault({ searchText: "never_match_card_notes", typeFilter: "PaymentCard" }).items[0]?.entryId, cardId);
    assert.equal(dev.rt.searchVault({ searchText: "never_match_card_notes", typeFilter: "WebsiteLogin" }).items.length, 0);

    // 2. STRICT NEGATIVE SECURITY CHECKS: NEVER match dedicated passwords, PINs, CVVs, first-12 card digits, codes, passport numbers, or URL query!
    for (const forbidden of [
      "NEVER_MATCH_THIS_PASSWORD",
      "NEVER_MATCH_ROUTER_PASSWORD",
      "LEAK_URL_QUERY",
      "4111",
      "2222",
      "3333",
      "654",
      "7890",
      "99887766",
      "4509",
      "112233",
    ]) {
      assert.equal(
        dev.rt.searchVault({ searchText: forbidden }).items.length,
        0,
        `Forbidden secret term MUST NOT match search: ${forbidden}`,
      );
    }

    // 3. List item subtitle masking check (matching on notes must never leak note text into subtitles)
    const all = dev.rt.searchVault({});
    const byId = new Map(all.items.map((i) => [i.entryId, i]));
    assert.equal(byId.get(secureNoteId)?.subtitle, "", "SecureNote shows title ONLY in list");
    assert.equal(byId.get(codeId)?.subtitle, "", "Code shows title ONLY in list");
    assert.equal(byId.get(passportId)?.subtitle, "", "Passport shows title ONLY in list");
    assert.equal(byId.get(cardId)?.subtitle, "Тинькофф Ёлка · •••• 9876");
    assert.equal(byId.get(passwordId)?.subtitle.includes("Чердак"), false, "Password subtitle must not expose notes");
    assert.ok(byId.get(simpleNoteId)?.subtitle.includes("яблоки"), "SimpleNote shows preview in list");

    // 4. Favorites-first alphabetical ordering
    const orderedTitles = all.items.map((i) => i.title);
    assert.deepEqual(orderedTitles, [
      "Alpha Secure Note", // favorite, A
      "Zebra Login",       // favorite, Z
      "Apple Pay Card",    // non-fav, A
      "Door Code",         // non-fav, D
      "Internal Passport", // non-fav, I
      "Router Admin",      // non-fav, R
      "Рецепт пирога",     // non-fav, Cyrillic
    ]);
    assert.equal(dev.rt.searchVault({ favoritesOnly: true }).items.length, 2);
    assert.equal(dev.rt.searchVault({ typeFilter: "PaymentCard" }).items.length, 1);

    // 5. Recents: local-only (zero outbox mutations!), most-recent-first, removed on delete, cleared on lock
    const outboxBeforeOpen = dev.rt.getState().outboxCount;
    await dev.rt.openEntryDetail(cardId);
    await dev.rt.openEntryDetail(loginId);
    await dev.rt.openEntryDetail(cardId); // duplicate moves to top
    assert.equal(dev.rt.getState().outboxCount, outboxBeforeOpen, "opening entries for recents must NOT create sync outbox ops");
    assert.deepEqual(
      dev.rt.searchVault({}).recents.map((r) => r.entryId),
      [cardId, loginId],
    );

    // Deleting an entry removes it from recents
    dev.rt.deleteEntry(cardId);
    await dev.rt.whenIdle();
    assert.deepEqual(
      dev.rt.searchVault({}).recents.map((r) => r.entryId),
      [loginId],
    );

    // Locking clears all in-memory decrypted entries, recents, and search results
    dev.rt.lock();
    assert.equal(dev.rt.searchVault({}).items.length, 0);
    assert.equal(dev.rt.searchVault({}).recents.length, 0);

    // 6. Verify O(N log N) iterative merge sort handles 2,000 entries (A23 target!) accurately & fast
    const synthetic2000 = Array.from({ length: 2000 }, (_, i) => ({
      entryId: `00000000-0000-4000-8000-${String(i + 1).padStart(12, "0")}`,
      changeSeq: i + 1,
      editedAt: "2026-07-01T10:00:00Z",
      payload: {
        schemaVersion: 1,
        entryType: "SimpleNote" as const,
        title: `Item ${String(2000 - i).padStart(4, "0")}`,
        favorite: i % 100 === 0,
        simpleNote: { body: "benchmark body" },
      },
    }));
    const t0 = performance.now();
    const res2000 = h.clientCore.searchVault(synthetic2000, [], [], {
      searchText: "",
      typeFilter: null,
      favoritesOnly: false,
      recentEntryIds: [],
    });
    const elapsedMs = performance.now() - t0;
    assert.equal(res2000.items.length, 2000);
    // First 20 must be favorites sorted ascending, followed by remaining 1,980 sorted ascending
    assert.equal(res2000.items.slice(0, 20).every((x) => x.favorite), true);
    assert.equal(res2000.items.slice(20).every((x) => !x.favorite), true);
    for (let i = 1; i < 20; i++) {
      assert.ok(res2000.items[i - 1].title < res2000.items[i].title);
    }
    for (let i = 21; i < 2000; i++) {
      assert.ok(res2000.items[i - 1].title < res2000.items[i].title);
    }
    assert.ok(elapsedMs < 250, `2,000-entry WASM search+sort should be fast, got ${elapsedMs.toFixed(1)}ms`);
  } finally {
    h.close();
  }
});

test("Slice 1B: Offline CSPRNG password generator (guarantees, exclusions, impossible settings, lock discard)", async () => {
  const h = await createTestHarness();
  try {
    const dev = await h.bootstrapDevice("gen-dev");
    const defaultOpts = {
      length: 15,
      includeLower: true,
      includeUpper: true,
      includeDigits: true,
      includeSymbols: true,
      excludeLookalikes: true,
    };

    const seen = new Set<string>();
    for (let i = 0; i < 25; i++) {
      const res = dev.rt.generatePassword(defaultOpts);
      assert.equal(res.ok, true);
      if (!res.ok) throw new Error("gen failed");
      const pwd = res.generated.password;
      assert.equal([...pwd].length, 15);
      assert.match(pwd, /[a-z]/, "must contain >= 1 lowercase");
      assert.match(pwd, /[A-Z]/, "must contain >= 1 uppercase");
      assert.match(pwd, /[0-9]/, "must contain >= 1 digit");
      assert.match(pwd, /[!@#$%^&*()\-_=+\[\]{};:,.<>?\/~]/, "must contain >= 1 symbol");
      assert.doesNotMatch(pwd, /[1lI0O]/, "lookalikes 1, l, I, 0, O must be excluded");
      assert.ok(res.generated.strengthScore >= 4 && res.generated.strengthScore <= 5);
      seen.add(pwd);
    }
    assert.equal(seen.size, 25, "25 CSPRNG 15-char generations must be distinct");

    // Independent class toggles (digits-only, no lookalikes -> only 2..9)
    const digitsOnly = dev.rt.generatePassword({
      length: 8,
      includeLower: false,
      includeUpper: false,
      includeDigits: true,
      includeSymbols: false,
      excludeLookalikes: true,
    });
    assert.equal(digitsOnly.ok, true);
    if (!digitsOnly.ok) throw new Error("digitsOnly failed");
    assert.match(digitsOnly.generated.password, /^[2-9]{8}$/);
    assert.equal(digitsOnly.generated.strengthScore, 1);

    // Impossible settings rejected cleanly
    assert.deepEqual(
      h.clientCore.generateVaultPassword({ ...defaultOpts, length: 3 }),
      { ok: false, error: "invalid_length" },
    );
    assert.deepEqual(
      h.clientCore.generateVaultPassword({ ...defaultOpts, length: 129 }),
      { ok: false, error: "invalid_length" },
    );
    assert.deepEqual(
      h.clientCore.generateVaultPassword({
        length: 12,
        includeLower: false,
        includeUpper: false,
        includeDigits: false,
        includeSymbols: false,
        excludeLookalikes: true,
      }),
      { ok: false, error: "no_character_classes_enabled" },
    );

    // Preview discarded immediately on app hide and on lock (zero history)
    assert.ok(dev.rt.getPasswordGeneratorPreview());
    dev.rt.onVisibilityHidden(h.getNowMs());
    assert.equal(dev.rt.getPasswordGeneratorPreview(), null, "preview discarded on visibility hidden");
    dev.rt.onVisibilityVisible(h.getNowMs() + 5_000);
    dev.rt.generatePassword(defaultOpts);
    assert.ok(dev.rt.getPasswordGeneratorPreview());
    dev.rt.lock();
    assert.equal(dev.rt.getPasswordGeneratorPreview(), null, "preview discarded on lock");
  } finally {
    h.close();
  }
});

test("Slice 1B: Encrypted drafts + A25 outdated draft + mid-confirm race + A26 deleted entry Save-as-new & Discard", async () => {
  const h = await createTestHarness();
  try {
    const devA = await h.bootstrapDevice("draft-phone-A");
    const devB = await h.bootstrapDevice("draft-laptop-B", devA.vaultKeyB64, devA.accountId);

    // Create initial entry on Device A & sync to Device B (seq 1)
    const origPayload: vault_domain_VaultEntryPayload = {
      schemaVersion: 1,
      entryType: "Password",
      title: "Shared Router",
      favorite: false,
      password: { username: "admin", password: "v1-password", notes: "" },
    };
    const initDraft = makeDraft(h.clientCore, origPayload);
    await devA.rt.saveLocalDraft(initDraft);
    const created = await devA.rt.saveDraftEntry({ draft: initDraft });
    assert.equal(created.ok, true);
    if (!created.ok) throw new Error("init create failed");
    const entryId = created.entryId;

    // Normal save must atomically delete the draft!
    assert.equal((await devA.store.listDrafts()).length, 0);

    devA.rt.triggerSyncNow();
    await devA.rt.whenIdle();
    devB.rt.triggerSyncNow();
    await devB.rt.whenIdle();

    const detailA = await devA.rt.openEntryDetail(entryId);
    assert.ok(detailA);
    assert.equal(detailA.entry.changeSeq, 1);

    // 1. Device A starts editing -> saves encrypted local draft (never touches outbox, distinct AAD!)
    const outboxBeforeDraft = (await devA.store.readOutbox(50)).length;
    const draftA: vault_domain_DraftPayload = {
      draftId: entryId,
      targetEntryId: entryId,
      baseServerVersion: 1,
      updatedAt: "2026-07-01T10:05:00Z",
      entry: {
        ...origPayload,
        password: { username: "admin", password: "deviceA-unfinished-draft", notes: "draft note" },
      },
    };
    assert.deepEqual(await devA.rt.saveLocalDraft(draftA), { ok: true });
    assert.equal((await devA.store.readOutbox(50)).length, outboxBeforeDraft, "drafts MUST NEVER enter outbox");

    // Distinct draft AAD check: opening stored draft ciphertext with entry AAD fails AuthFailed!
    const storedDraft = (await devA.store.listDrafts())[0];
    assert.deepEqual(
      h.clientCore.openVaultEntry(
        devA.vaultKeyB64,
        devA.accountId,
        1,
        storedDraft.draftId,
        "UpsertEntry",
        storedDraft.envelope,
      ),
      { ok: false, error: "AuthFailed" },
    );

    // Draft survives lock + unlock on Device A
    devA.rt.lock();
    assert.equal(devA.rt.getDecryptedDraft(entryId), null);
    devA.rt.unlockWithVaultKey(devA.vaultKeyB64);
    await devA.rt.hydrateUnlockedCache();
    assert.equal(devA.rt.getDecryptedDraft(entryId)?.entry.password?.password, "deviceA-unfinished-draft");

    // 2. A25 Outdated Draft: Device B updates entry -> seq 2 -> Device A pulls seq 2
    h.advanceMs(5_000);
    const editB1 = makeDraft(
      h.clientCore,
      { ...origPayload, password: { username: "admin", password: "deviceB-v2-password", notes: "" } },
      { draftId: entryId, targetEntryId: entryId, baseServerVersion: 1, updatedAt: "2026-07-01T10:05:05Z" },
    );
    await devB.rt.saveLocalDraft(editB1);
    assert.equal((await devB.rt.saveDraftEntry({ draft: editB1 })).ok, true);
    devB.rt.triggerSyncNow();
    await devB.rt.whenIdle();

    devA.rt.triggerSyncNow();
    await devA.rt.whenIdle();

    // Device A's saved entry updated to seq 2, draft PRESERVED and flagged Outdated(1, 2)!
    const reopenedA = await devA.rt.openEntryDetail(entryId);
    assert.ok(reopenedA);
    assert.equal(reopenedA.entry.changeSeq, 2);
    assert.equal(reopenedA.entry.payload.password?.password, "deviceB-v2-password");
    assert.equal(reopenedA.draft?.entry.password?.password, "deviceA-unfinished-draft");
    assert.deepEqual(reopenedA.conflict, {
      kind: "Outdated",
      baseServerVersion: 1,
      currentServerVersion: 2,
    });

    // NormalSave MUST block with RequireOutdatedConfirm(1, 2)
    const normalAttempt = await devA.rt.saveDraftEntry({ draft: draftA, intent: "NormalSave" });
    assert.equal(normalAttempt.ok, false);
    assert.ok("decision" in normalAttempt && normalAttempt.decision.kind === "RequireOutdatedConfirm");

    // 3. A25 Mid-confirmation race: Device B pushes seq 3 BEFORE Device A confirms Save anyway for seq 2!
    h.advanceMs(5_000);
    const editB2 = makeDraft(
      h.clientCore,
      { ...origPayload, password: { username: "admin", password: "deviceB-v3-password", notes: "" } },
      { draftId: entryId, targetEntryId: entryId, baseServerVersion: 2, updatedAt: "2026-07-01T10:05:10Z" },
    );
    await devB.rt.saveLocalDraft(editB2);
    assert.equal((await devB.rt.saveDraftEntry({ draft: editB2 })).ok, true);
    devB.rt.triggerSyncNow();
    await devB.rt.whenIdle();
    devA.rt.triggerSyncNow();
    await devA.rt.whenIdle();

    // Stale confirmation for version 2 MUST fail with RequireOutdatedConfirm(1, 3)!
    const staleConfirm = await devA.rt.saveDraftEntry({
      draft: draftA,
      intent: "ForceOverwriteOutdated",
      acknowledgedServerVersion: 2,
    });
    assert.equal(staleConfirm.ok, false);
    assert.deepEqual(
      "decision" in staleConfirm ? staleConfirm.decision : null,
      { kind: "RequireOutdatedConfirm", baseServerVersion: 1, currentServerVersion: 3 },
    );

    // Fresh confirmation for version 3 succeeds, deletes draft atomically, and commits overwrite!
    h.advanceMs(5_000);
    const confirmedOverwrite = await devA.rt.saveDraftEntry({
      draft: draftA,
      intent: "ForceOverwriteOutdated",
      acknowledgedServerVersion: 3,
    });
    assert.equal(confirmedOverwrite.ok, true);
    const versions = (await devA.rt.openEntryDetail(entryId))?.entry.payload.password?.passwordHistory;
    assert.equal(versions?.length, 2);
    assert.ok(versions?.[0].value === editB2.entry.password?.password);
    assert.ok(versions?.[1].value === editB1.entry.password?.password);
    assert.equal((await devA.store.listDrafts()).length, 0);
    devA.rt.triggerSyncNow();
    await devA.rt.whenIdle();
    devB.rt.triggerSyncNow();
    await devB.rt.whenIdle();
    assert.equal((await devB.rt.openEntryDetail(entryId))?.entry.payload.password?.password, "deviceA-unfinished-draft");

    // 4. A26 Deleted Entry Race: Device A has a draft; Device B deletes entry; Device A pulls deletion!
    const draftBeforeDelete: vault_domain_DraftPayload = {
      draftId: entryId,
      targetEntryId: entryId,
      baseServerVersion: 4,
      updatedAt: "2026-07-01T10:06:00Z",
      entry: {
        ...origPayload,
        title: "Rescued Router Config",
        password: { username: "admin", password: "unsaved-rescue-pw", notes: "" },
      },
    };
    await devA.rt.saveLocalDraft(draftBeforeDelete);

    h.advanceMs(5_000);
    devB.rt.deleteEntry(entryId);
    await devB.rt.whenIdle();
    devB.rt.triggerSyncNow();
    await devB.rt.whenIdle();
    devA.rt.triggerSyncNow();
    await devA.rt.whenIdle();

    // Original entry is deleted tombstone; draft is PRESERVED and flagged Deleted!
    assert.equal((await devA.store.getEntry(entryId))?.isDeleted, true);
    const draftStatuses = await devA.rt.listDraftStatuses();
    assert.equal(draftStatuses.length, 1);
    assert.deepEqual(draftStatuses[0].conflict, { kind: "Deleted" });

    // BOTH NormalSave AND ForceOverwriteOutdated MUST be blocked on a deleted entry (NEVER overwrite deletion!)
    const tryNormal = await devA.rt.saveDraftEntry({ draft: draftBeforeDelete, intent: "NormalSave" });
    assert.equal(tryNormal.ok, false);
    assert.deepEqual("decision" in tryNormal ? tryNormal.decision : null, { kind: "RequireDeletedAction" });

    const tryForce = await devA.rt.saveDraftEntry({
      draft: draftBeforeDelete,
      intent: "ForceOverwriteOutdated",
      acknowledgedServerVersion: 5,
    });
    assert.equal(tryForce.ok, false);
    assert.deepEqual("decision" in tryForce ? tryForce.decision : null, { kind: "RequireDeletedAction" });

    // Save as new creates an independent entry with a fresh UUID, deletes old draft, leaves deleted ID untouched!
    h.advanceMs(5_000);
    const saveNew = await devA.rt.saveDraftEntry({
      draft: draftBeforeDelete,
      intent: "SaveAsNewAfterDelete",
    });
    assert.equal(saveNew.ok, true);
    if (!saveNew.ok) throw new Error("save as new failed");
    assert.notEqual(saveNew.entryId, entryId, "Save as new MUST mint a fresh entry UUID");
    assert.equal((await devA.store.getEntry(entryId))?.isDeleted, true, "original deleted ID remains tombstone");
    assert.equal((await devA.store.listDrafts()).length, 0, "old draft deleted atomically");

    // Save-as-new idempotency guard: duplicate SaveAsNewAfterDelete for already-consumed draft creates ZERO extra entries!
    const dupSaveNew = await devA.rt.saveDraftEntry({
      draft: draftBeforeDelete,
      intent: "SaveAsNewAfterDelete",
    });
    assert.equal(dupSaveNew.ok, false);
    assert.equal("txConflict" in dupSaveNew ? dupSaveNew.txConflict : null, "DraftAlreadyConsumed");

    // Only the 1 newly rescued entry exists live on Device A (original stays tombstoned)
    assert.equal(devA.rt.searchVault({}).items.length, 1);
    assert.equal(devA.rt.searchVault({}).items[0].entryId, saveNew.entryId);
  } finally {
    h.close();
  }
});

test("B18: delayed activity must not extend expired timers; duplicate hide preserves first deadline", async () => {
  const h = await createTestHarness();
  try {
    const { rt } = await h.bootstrapDevice("clock");
    const start = h.getNowMs();
    rt.onVisibilityHidden(start);
    rt.onVisibilityHidden(start + 50_000);
    assert.equal(rt.onVisibilityVisible(start + 60_000), "LockBackgroundExpired");
    assert.equal(rt.isUnlockedInMemory(), false);
    const { rt: idle } = await h.bootstrapDevice("idle");
    idle.recordUserActivity(start + 300_001);
    assert.equal(idle.isUnlockedInMemory(), false);
  } finally { h.close(); }
});

test("B18: failed timer write leaves the previous policy active", async () => {
  const h = await createTestHarness();
  try {
    const { rt, store } = await h.bootstrapDevice("settings");
    const was = rt.getLockPolicy();
    store.setLockPolicy = async () => { throw new DOMException("full", "QuotaExceededError"); };
    const res = await rt.setLockPolicy({ idleTimeoutMs: 900_000, backgroundTimeoutMs: 300_000 }).catch(() => null);
    assert.deepEqual(rt.getLockPolicy(), was);
    assert.equal(res?.ok, false);
  } finally { h.close(); }
});

test("Slice 1B: B12/R7 privacy curtain, camera stop, wall-clock idle/bg timers, A24 60s poll, A8/A9 sign-out & A11 tab lock", async () => {
  const h = await createTestHarness("2026-07-01T12:00:00Z");
  try {
    const dev = await h.bootstrapDevice("timer-dev");

    // 1. B12 / R7: Camera stop + privacy curtain + resume BEFORE timeout vs lock AFTER timeout
    const cameraGuard = new CameraSafetyGuard();
    let trackStopped = false;
    cameraGuard.registerStream({
      getTracks: () => [{ stop: () => { trackStopped = true; } }],
    });
    assert.equal(cameraGuard.hasActiveCamera(), true);

    const epochBeforeHide = dev.rt.getState().sessionEpoch;
    cameraGuard.stopAll();
    const hideAction = dev.rt.onVisibilityHidden(h.getNowMs());
    assert.equal(trackStopped, true, "camera tracks stopped immediately on app switch");
    assert.equal(cameraGuard.hasActiveCamera(), false);
    assert.equal(hideAction, "HideOnly");
    assert.equal(dev.rt.isPrivacyHidden(), true);
    assert.equal(dev.rt.isUnlockedInMemory(), true, "remains unlocked before 60s background timeout");

    // Return after 30s (< 60s background timeout) -> resumes unlocked with same epoch (photo still accepted!)
    h.advanceMs(30_000);
    const resumeEarly = dev.rt.onVisibilityVisible(h.getNowMs());
    assert.equal(resumeEarly, "StayUnlocked");
    assert.equal(dev.rt.isPrivacyHidden(), false);
    assert.equal(dev.rt.isUnlockedInMemory(), true);
    assert.equal(
      cameraGuard.canAcceptSelectedPhoto(epochBeforeHide, dev.rt.getState().sessionEpoch, dev.rt.isUnlockedInMemory()),
      true,
    );

    // Switch away again, simulate OS sleep for 61s (>= 60s default background timeout) -> locks immediately on return!
    const draft = makeDraft(h.clientCore, {
      schemaVersion: 1,
      entryType: "SimpleNote",
      title: "Draft Across Background Lock",
      favorite: false,
      simpleNote: { body: "preserved encrypted draft" },
    });
    await dev.rt.saveLocalDraft(draft);
    dev.rt.onVisibilityHidden(h.getNowMs());
    h.advanceMs(61_000);
    const resumeLate = dev.rt.onVisibilityVisible(h.getNowMs());
    assert.equal(resumeLate, "LockBackgroundExpired");
    assert.equal(dev.rt.isUnlockedInMemory(), false);
    assert.equal(dev.rt.getState().mode, "Locked");
    assert.equal(
      cameraGuard.canAcceptSelectedPhoto(epochBeforeHide, dev.rt.getState().sessionEpoch, dev.rt.isUnlockedInMemory()),
      false,
      "photo arriving after lock MUST be rejected (B12)",
    );
    // Encrypted draft preserved across background lock!
    assert.equal((await dev.store.listDrafts()).length, 1);

    // 2. Idle timeout (5 min) + A24 rule: 60-second polling MUST NEVER reset the idle lock timer!
    dev.rt.unlockWithVaultKey(dev.vaultKeyB64);
    await dev.rt.hydrateUnlockedCache();
    assert.equal(dev.rt.getNextPollDelayMs(), 60_000);

    for (let min = 1; min <= 4; min++) {
      h.advanceMs(60_000);
      dev.rt.pollTick();
      await dev.rt.whenIdle();
      assert.equal(dev.rt.checkIdleTimer(h.getNowMs()), "StayUnlocked");
      assert.equal(dev.rt.isUnlockedInMemory(), true);
    }
    // At minute 5 (300,000 ms elapsed since unlock with ONLY poll ticks and zero user activity) -> MUST lock!
    h.advanceMs(60_000);
    dev.rt.pollTick();
    await dev.rt.whenIdle();
    assert.equal(dev.rt.checkIdleTimer(h.getNowMs()), "LockIdleExpired");
    assert.equal(dev.rt.isUnlockedInMemory(), false);

    // 3. A24 Polling exponential backoff on server/network errors + reset on Sync Now
    dev.rt.unlockWithVaultKey(dev.vaultKeyB64);
    h.setServerOutage(true);
    dev.rt.pollTick();
    await dev.rt.whenIdle();
    assert.equal(dev.rt.getNextPollDelayMs(), 120_000);
    dev.rt.pollTick();
    await dev.rt.whenIdle();
    assert.equal(dev.rt.getNextPollDelayMs(), 240_000);
    dev.rt.pollTick();
    await dev.rt.whenIdle();
    assert.equal(dev.rt.getNextPollDelayMs(), 300_000);
    h.setServerOutage(false);
    dev.rt.triggerSyncNow();
    await dev.rt.whenIdle();
    assert.equal(dev.rt.getNextPollDelayMs(), 60_000);

    // 4. Configurable lock policy validation (valid & invalid boundaries)
    assert.deepEqual(
      await dev.rt.setLockPolicy({ idleTimeoutMs: 5_000, backgroundTimeoutMs: 60_000 }),
      { ok: false, code: "invalid_idle_timeout" },
    );
    assert.deepEqual(
      await dev.rt.setLockPolicy({ idleTimeoutMs: 60_000, backgroundTimeoutMs: 0 }),
      { ok: true },
    );
    assert.deepEqual(await dev.store.getLockPolicy(), { idleTimeoutMs: 60_000, backgroundTimeoutMs: 0 });

    // 5. A8 Single-Account Profile Guard
    const profileGuard = new SingleAccountProfileGuard();
    assert.equal(
      profileGuard.admitAccount({
        accountId: dev.accountId,
        username: "member_one",
        deviceAuthId: dev.deviceAuthId,
        apiBaseUrl: "https://pwdmngr.test",
      }).ok,
      true,
    );
    const secondAdmit = profileGuard.admitAccount({
      accountId: "99999999-9999-4999-8999-999999999999",
      username: "member_two",
      deviceAuthId: "88888888-8888-4888-8888-888888888888",
      apiBaseUrl: "https://pwdmngr.test",
    });
    assert.equal(secondAdmit.ok, false);
    if (!secondAdmit.ok) {
      assert.equal(secondAdmit.code, "another_account_present");
    }

    // 6. A9 Voluntary Offline Sign-Out Warning (separate outbox & draft counts, cancel vs discard offline)
    dev.rt.setOnline(false);
    // Create 1 unsynced outbox save (while 1 encrypted draft already exists from above!)
    const unsyncedDraft = makeDraft(h.clientCore, {
      schemaVersion: 1,
      entryType: "Code",
      title: "Offline Unsynced Entry",
      favorite: false,
      code: { code: "1122", notes: "" },
    });
    assert.equal((await dev.rt.saveDraftEntry({ draft: unsyncedDraft })).ok, true);

    const check = await dev.rt.checkSignOutLive();
    assert.equal(check.requiresConfirmation, true);
    assert.equal(check.outboxCount, 1, "separate unsynced change count");
    assert.equal(check.draftCount, 1, "separate unfinished draft count");

    // Cancel sign-out -> vault & local work remain 100% intact
    const cancelled = await dev.rt.signOutLive(false);
    assert.equal(cancelled.state.mode, "Unlocked");
    assert.equal(dev.store.wiped, false);

    // Explicit Sign out and discard -> completes OFFLINE, wipes all local data & allows second account
    const discarded = await dev.rt.signOutLive(true);
    assert.equal(discarded.state.mode, "SignedOut");
    assert.equal(dev.store.wiped, true);
    assert.equal((await dev.store.listDrafts()).length, 0);
    assert.equal((await dev.store.listEntries()).length, 0);
    profileGuard.clearProfile();
    assert.equal(
      profileGuard.admitAccount({
        accountId: "99999999-9999-4999-8999-999999999999",
        username: "member_two",
        deviceAuthId: "88888888-8888-4888-8888-888888888888",
        apiBaseUrl: "https://pwdmngr.test",
      }).ok,
      true,
    );

    // 7. A11 Exclusive Window Lock (second tab stays locked until first tab releases!)
    const broker = new InMemoryTabLockBroker();
    const tab1 = await broker.tryAcquire();
    assert.equal(tab1.acquired, true);
    const tab2Blocked = await broker.tryAcquire();
    assert.equal(tab2Blocked.acquired, false, "second tab MUST stay locked while first holds exclusive lock");
    tab1.release();
    const tab2AfterRelease = await broker.tryAcquire();
    assert.equal(tab2AfterRelease.acquired, true, "second tab unlocks cleanly once first releases");
    tab2AfterRelease.release();
  } finally {
    h.close();
  }
});

test("Tags: sync, any-match filter, rename, merge, delete and drafts across two devices", async () => {
  const h = await createTestHarness();
  try {
    const a = await h.bootstrapDevice("tags A");
    const b = await h.bootstrapDevice("tags B", a.vaultKeyB64, a.accountId);
    const sync = async () => {
      for (const d of [a, b, a]) { d.rt.triggerSyncNow(); await d.rt.whenIdle(); }
    };
    const note = async (title: string) => {
      const draft = makeDraft(h.clientCore, { schemaVersion: 1, entryType: "SimpleNote", title, favorite: false, simpleNote: { body: "x" } });
      assert.ok((await a.rt.saveLocalDraft(draft)).ok);
      const res = await a.rt.saveDraftEntry({ draft });
      if (!res.ok) throw new Error("save failed");
      return res.entryId;
    };
    const tag = async (name: string) => {
      const res = await a.rt.saveTag({ name });
      if (!res.ok) throw new Error(res.code);
      return res.tagId;
    };
    const titles = (rt: typeof a.rt, tagFilter: string[]) => rt.searchVault({ tagFilter }).items.map(i => i.title);
    const one = await note("One"), two = await note("Two"), three = await note("Three");
    a.rt.setOnline(false);
    const family = await tag("  Семья "), docs = await tag("Документы"), trips = await tag("Поездки");
    assert.equal(await tag("семья"), family, "names differing only in case are one tag");
    assert.deepEqual(await a.rt.saveTag({ name: "   " }), { ok: false, code: "tag_name_required" });
    assert.ok((await a.rt.saveTag({ name: "Я".repeat(64) })).ok);
    assert.deepEqual(await a.rt.saveTag({ name: "Ж".repeat(65) }), { ok: false, code: "tag_name_too_long" });
    assert.ok((await a.rt.setEntryTags(one, [family, trips])).ok);
    assert.ok((await a.rt.setEntryTags(two, [docs])).ok);
    assert.deepEqual(titles(a.rt, [family, docs]), ["One", "Two"]);
    assert.deepEqual(titles(a.rt, []), ["One", "Three", "Two"]);
    const queued = (await a.store.readOutbox(50)).length;
    assert.ok((await a.rt.setEntryTags(one, [trips, family])).ok);
    assert.equal((await a.store.readOutbox(50)).length, queued, "the same tags must not enqueue a write");

    a.rt.setOnline(true);
    await sync();
    assert.deepEqual(titles(b.rt, [docs, trips]), ["One", "Two"]);
    assert.equal(b.rt.listTags().find(t => t.tagId === family)?.name, "Семья");

    assert.ok((await b.rt.saveTag({ tagId: docs, name: "Бумаги" })).ok);
    await sync();
    assert.equal(a.rt.listTags().find(t => t.tagId === docs)?.name, "Бумаги");
    assert.deepEqual(titles(a.rt, [docs]), ["Two"]);

    // An open draft follows the tags chosen on the saved entry instead of undoing them later.
    const saved = (await a.rt.openEntryDetail(three))!.entry;
    const pending = makeDraft(h.clientCore, { ...saved.payload, title: "Three draft" }, { targetEntryId: three });
    assert.ok((await a.rt.saveLocalDraft(pending)).ok);
    assert.ok((await a.rt.setEntryTags(three, [trips])).ok);
    assert.deepEqual((await a.rt.openEntryDetail(three))?.draft?.entry.tagIds, [trips]);

    assert.deepEqual(await a.rt.saveTag({ tagId: trips, name: "СЕМЬЯ" }), { ok: false, code: "tag_name_taken" });
    assert.deepEqual(await a.rt.saveTag({ tagId: trips, name: "СЕМЬЯ", merge: true }), { ok: true, tagId: family });
    await sync();
    assert.equal(b.rt.listTags().some(t => t.tagId === trips), false);
    assert.deepEqual(titles(b.rt, [family]), ["One", "Three"]);
    assert.deepEqual((await b.rt.openEntryDetail(one))?.entry.payload.tagIds, [family], "no duplicate after merging");
    assert.deepEqual((await a.rt.openEntryDetail(three))?.draft?.entry.tagIds, [family]);

    const backup = a.rt.exportPlaintextBackup({ freshAuthVerified: true, plaintextWarningAccepted: true });
    if (!backup.ok) throw new Error(backup.code);
    const valid = await a.rt.validateBackupOffline({ fileJson: backup.exported.fileJson });
    if (!valid.ok) throw new Error(valid.code);
    assert.ok(valid.backup.tags.some(t => t.tagId === family && t.name === "Семья"));
    const old = JSON.parse(backup.exported.fileJson);
    delete old.tags;
    const before = await a.rt.validateBackupOffline({ fileJson: JSON.stringify(old) });
    assert.ok(before.ok && before.backup.tags.length === 0, "files made before tags stay readable");

    // Banks and tags share one record store; a tag must not block deleting an unused bank.
    const bank = await a.rt.saveBank({ name: "Bank", archived: false });
    if (!bank.ok) throw new Error(bank.code);
    await sync();
    const row = a.rt.listManagedBanks().find(x => x.bankId === bank.bankId)!;
    assert.deepEqual(await a.rt.deleteBank(bank.bankId, row.changeSeq), { ok: true });

    assert.ok((await b.rt.deleteTag(family)).ok);
    await sync();
    assert.equal(a.rt.listTags().some(t => t.tagId === family), false);
    assert.equal(a.rt.searchVault().items.length, 3, "deleting a tag keeps its entries");
    assert.equal(await a.rt.countUnreadableRecords(), 0);
    a.rt.lock();
    assert.deepEqual(a.rt.listTags(), []);
    assert.deepEqual(await a.rt.saveTag({ name: "Locked" }), { ok: false, code: "vault_locked" });
  } finally { h.close(); }
});

test("Clear vault: deletes only confirmed entries matching type and any tag, with their drafts, on both devices", async () => {
  const h = await createTestHarness();
  try {
    const a = await h.bootstrapDevice("clear A");
    const b = await h.bootstrapDevice("clear B", a.vaultKeyB64, a.accountId);
    const sync = async () => { for (const d of [a, b, a]) { d.rt.triggerSyncNow(); await d.rt.whenIdle(); } };
    const add = async (title: string, secure = false) => {
      const draft = makeDraft(h.clientCore, secure
        ? { schemaVersion: 1, entryType: "Password", title, favorite: false, password: { username: "", notes: "", password: "synthetic" } }
        : { schemaVersion: 1, entryType: "SimpleNote", title, favorite: false, simpleNote: { body: "x" } });
      assert.ok((await a.rt.saveLocalDraft(draft)).ok);
      const res = await a.rt.saveDraftEntry({ draft });
      if (!res.ok) throw new Error("save failed");
      return res.entryId;
    };
    const titles = (rt: typeof a.rt) => rt.searchVault().items.map(i => i.title).sort();
    const t1 = await a.rt.saveTag({ name: "Old" }), t2 = await a.rt.saveTag({ name: "Work" });
    if (!t1.ok || !t2.ok) throw new Error("tag failed");
    const n1 = await add("N1"), n2 = await add("N2"), n3 = await add("N3"), p1 = await add("P1", true);
    assert.ok((await a.rt.setEntryTags(n1, [t1.tagId])).ok);
    assert.ok((await a.rt.setEntryTags(n2, [t2.tagId])).ok);
    assert.ok((await a.rt.setEntryTags(p1, [t1.tagId])).ok);
    await sync();
    const saved = (await a.rt.openEntryDetail(n1))!.entry;
    assert.ok((await a.rt.saveLocalDraft(makeDraft(h.clientCore, { ...saved.payload, title: "N1 draft" }, { targetEntryId: n1 }))).ok);
    assert.ok((await a.rt.saveLocalDraft(makeDraft(h.clientCore, { ...saved.payload, title: "New" }))).ok);
    const all = [n1, n2, n3, p1];
    assert.deepEqual(a.rt.listClearCandidates().map(e => e.title), ["N1", "N2", "N3", "P1"]);

    assert.equal((await a.rt.clearEntries(all, { types: [], tagIds: [] }, false)).code, "fresh_auth_required");
    assert.equal(titles(a.rt).length, 4);

    a.rt.setOnline(false);
    const filter = { types: ["SimpleNote" as const], tagIds: [t1.tagId, t2.tagId] };
    // A failed write is reported and leaves its entry; running again finishes the job.
    const commit = a.store.commitGuardedLocalSave.bind(a.store);
    let writes = 0;
    a.store.commitGuardedLocalSave = async (op, guard) => {
      if (++writes === 2) throw new DOMException("full", "QuotaExceededError");
      return commit(op, guard);
    };
    try {
      assert.deepEqual(await a.rt.clearEntries(all, filter, true), { ok: false, deleted: 1, left: 3, code: "local_storage_error" });
    } finally { a.store.commitGuardedLocalSave = commit; }
    assert.deepEqual(titles(a.rt), ["N2", "N3", "P1"]);
    // The stored row moved on since the cache was filled: it may no longer match, so it stays.
    const getEntry = a.store.getEntry.bind(a.store);
    a.store.getEntry = async id => { const row = await getEntry(id); return row && { ...row, changeSeq: row.changeSeq + 1 }; };
    try { assert.equal((await a.rt.clearEntries([n2], filter, true)).code, "entry_changed"); }
    finally { a.store.getEntry = getEntry; }
    assert.deepEqual(await a.rt.clearEntries([n2], filter, true), { ok: true, deleted: 1, left: 0 });
    assert.deepEqual((await a.store.listDrafts()).map(d => d.targetEntryId ?? null), [null], "only the draft of a new entry stays");

    a.rt.setOnline(true);
    await sync();
    assert.deepEqual(titles(b.rt), ["N3", "P1"]);
    assert.equal(b.rt.listTags().length, 2, "tags stay");

    // An entry the user did not confirm is kept even when clearing everything.
    const late = await add("Late");
    assert.deepEqual(await a.rt.clearEntries([n3, p1], { types: [], tagIds: [] }, true), { ok: true, deleted: 2, left: 0 });
    await sync();
    assert.deepEqual(titles(b.rt), ["Late"]);
    a.rt.lock();
    assert.equal((await a.rt.clearEntries([late], { types: [], tagIds: [] }, true)).code, "vault_locked");
    assert.deepEqual(a.rt.listClearCandidates(), []);
  } finally { h.close(); }
});

test("Sync: a long queue asks for the next batch until empty, and stops without progress", async () => {
  const h = await createTestHarness();
  try {
    const a = await h.bootstrapDevice("queue A");
    let asked = 0, fail = "";
    const rt = new VaultRuntime({
      core: h.clientCore, store: a.store, apiBaseUrl: "https://pwdmngr.test", bearerToken: a.token, initialState: { ...a.rt.getState(), mode: "Locked" },
      now: () => new Date(h.getNowMs()), onMoreToSend: () => { asked++; },
      fetchFn: async (input, init) => {
        if (fail && String(input).includes("/api/sync/push")) {
          if (fail === "offline") throw new Error("offline");
          const { ops } = JSON.parse(String(init?.body));
          return Response.json({ generationMismatch: null, results: ops.map((o: any) => ({ opId: o.opId, status: fail, changeSeq: null })) });
        }
        return h.fetchFn(input, init);
      },
    });
    rt.unlockWithVaultKey(a.vaultKeyB64);
    await rt.hydrateUnlockedCache();
    rt.setOnline(false);
    for (let i = 0; i < 120; i++) assert.ok((await rt.saveTag({ name: `Tag ${i}` })).ok);
    rt.setOnline(true);
    const round = async () => { rt.triggerSyncNow(); await rt.whenIdle(); return [rt.getState().outboxCount, asked]; };
    for (fail of ["offline", "Rejected"]) assert.deepEqual(await round(), [120, 0], fail);
    fail = "";
    assert.deepEqual(await round(), [70, 1]);
    assert.deepEqual(await round(), [20, 2]);
    assert.deepEqual(await round(), [0, 2]);
    assert.equal((await a.store.readOutbox(200)).length, 0);
  } finally { h.close(); }
});
