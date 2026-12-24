import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

import { loadClientCore, type ClientState } from "../generated/ak0/ClientCore/ClientCore.ts";
import { InMemoryAccountStore } from "../web/src/adapters/idb.ts";
import { VaultRuntime } from "../web/src/worker/vaultRuntime.ts";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const clientWasmBytes = fs.readFileSync(
  path.join(root, "generated", "ak0", "ClientCore", "ClientCore.wasm"),
);

async function createUnlockedRuntime() {
  const core = await loadClientCore(clientWasmBytes);
  const vk = core.generateNewVaultKey();
  assert.equal(vk.ok, true);
  if (!vk.ok) throw new Error("vk failed");

  const store = new InMemoryAccountStore();
  const initialState: ClientState = {
    mode: "Locked",
    accountId: "00000000-0000-4000-8000-000000000001",
    deviceAuthId: "00000000-0000-4000-8000-000000000002",
    generation: 1,
    passwordVersion: 1,
    lastSeq: 0,
    latestSavedServerSeq: 0,
    clientSyncVersion: 1,
    sessionEpoch: 1,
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
    core,
    store,
    apiBaseUrl: "https://pwdmngr.test",
    bearerToken: "synthetic-token",
    initialState,
    fetchFn: async () => new Response(JSON.stringify({}), { status: 503 }),
    now: () => new Date("2026-12-24T12:00:00Z"),
  });
  rt.unlockWithVaultKey(vk.value);
  await rt.hydrateUnlockedCache();
  return { rt, store, core };
}

function makeSyntheticCsv(count: number): string {
  const lines = ["mSecure6 CSV export file"];
  for (let i = 1; i <= count; i++) {
    lines.push(
      `Synth Login ${i},Login,,,Website|2|https://s${i}.example.test,Username|7|u${i},Password|8|SyntheticPw#${i}!`,
    );
  }
  return lines.join("\n");
}

test("mSecure import cancel: midway stop preserves committed entries, wrong sessionId ignored, re-import resumes", async () => {
  const { rt, store } = await createUnlockedRuntime();
  const csv = makeSyntheticCsv(6);

  const preview = await rt.previewMsecureCsv(csv, "synth.csv");
  assert.equal(preview.ok, true);
  if (!preview.ok) return;
  const ids = preview.summary.candidates.map((c) => c.id);

  // Wrong session ID at record 1 must be ignored; real cancel at record 2 must stop the import.
  const res = await rt.commitMsecureImport(preview.sessionId, ids, (done) => {
    if (done === 1) {
      rt.cancelMsecureImport("wrong-session-id");
    } else if (done === 2) {
      rt.cancelMsecureImport(preview.sessionId);
    }
  });

  assert.equal(res.ok, false);
  assert.equal(res.cancelled, true);
  assert.equal(res.stoppedByLock, false);
  assert.equal(res.imported, 2);
  assert.equal(res.skipped, 0);
  assert.equal(res.failed, 0);
  assert.equal(res.remaining, 4);
  assert.equal(res.code, "cancelled");

  const storedAfterCancel = (await store.listEntries()).filter((e) => !e.isDeleted);
  assert.equal(storedAfterCancel.length, 2);

  // Re-importing the same CSV marks the 2 saved entries as duplicates and imports the remaining 4.
  const preview2 = await rt.previewMsecureCsv(csv, "synth.csv");
  assert.equal(preview2.ok, true);
  if (!preview2.ok) return;
  assert.equal(preview2.summary.duplicateCount, 2);
  assert.equal(preview2.summary.newCount, 4);
  const remainingIds = preview2.summary.candidates
    .filter((c) => c.status === "new")
    .map((c) => c.id);
  const res2 = await rt.commitMsecureImport(preview2.sessionId, remainingIds);
  assert.equal(res2.ok, true);
  assert.equal(res2.cancelled, false);
  assert.equal(res2.imported, 4);
  assert.equal(res2.remaining, 0);

  const storedAfterResume = (await store.listEntries()).filter((e) => !e.isDeleted);
  assert.equal(storedAfterResume.length, 6);
});

test("mSecure import cancel: overlapping commit rejected, cancel after last record completes cleanly, lock stops import", async () => {
  const { rt } = await createUnlockedRuntime();
  const csv = makeSyntheticCsv(4);

  const preview = await rt.previewMsecureCsv(csv, "synth.csv");
  assert.equal(preview.ok, true);
  if (!preview.ok) return;
  const ids = preview.summary.candidates.map((c) => c.id);

  // Overlapping commit must be rejected synchronously while first is running.
  let overlapCode: string | undefined;
  const firstPromise = rt.commitMsecureImport(preview.sessionId, ids, async (done) => {
    if (done === 1) {
      const overlap = await rt.commitMsecureImport(preview.sessionId, ids);
      overlapCode = overlap.code;
    }
    if (done === ids.length) {
      // Cancel arriving after the final record saved must report normal completion.
      rt.cancelMsecureImport(preview.sessionId);
    }
  });
  const firstRes = await firstPromise;
  assert.equal(overlapCode, "import_already_running");
  assert.equal(firstRes.ok, true);
  assert.equal(firstRes.cancelled, false);
  assert.equal(firstRes.imported, 4);
  assert.equal(firstRes.remaining, 0);

  // Locking mid-import must stop cleanly with stoppedByLock: true and cancelled: false.
  const previewLock = await rt.previewMsecureCsv(makeSyntheticCsv(5).replaceAll("Synth Login", "Lock Test"), "lock.csv");
  assert.equal(previewLock.ok, true);
  if (!previewLock.ok) return;
  const lockIds = previewLock.summary.candidates.map((c) => c.id);
  const lockRes = await rt.commitMsecureImport(previewLock.sessionId, lockIds, (done) => {
    if (done === 1) rt.lock();
  });
  assert.equal(lockRes.ok, false);
  assert.equal(lockRes.stoppedByLock, true);
  assert.equal(lockRes.cancelled, false);
  assert.equal(lockRes.imported, 1);
  assert.equal(lockRes.remaining, 4);
});

test("mSecure import: defers sync until completion, links first-class banks, preserves PIN/CVV order", async () => {
  const core = await loadClientCore(clientWasmBytes);
  const vk = core.generateNewVaultKey();
  assert.equal(vk.ok, true);
  if (!vk.ok) throw new Error("vk failed");

  const store = new InMemoryAccountStore();
  let statusCallsDuringImport = 0;
  let totalStatusCalls = 0;
  let inImport = false;
  const rt = new VaultRuntime({
    core,
    store,
    apiBaseUrl: "https://pwdmngr.test",
    bearerToken: "synthetic-token",
    initialState: {
      mode: "Locked",
      accountId: "00000000-0000-4000-8000-000000000001",
      deviceAuthId: "00000000-0000-4000-8000-000000000002",
      generation: 1,
      passwordVersion: 1,
      lastSeq: 0,
      latestSavedServerSeq: 0,
      clientSyncVersion: 1,
      sessionEpoch: 1,
      syncPausedUpdate: false,
      activeSyncOpId: null,
      pendingOp: null,
      serverCoveredSeq: 0,
      restoreBaselineSeq: 0,
      localExport: null,
      outboxCount: 0,
      outboxMaxSeq: 0,
      nextOpSeq: 1,
    },
    fetchFn: async (url) => {
      if (String(url).includes("/api/status")) {
        totalStatusCalls++;
        if (inImport) statusCallsDuringImport++;
      }
      return new Response(JSON.stringify({}), { status: 503 });
    },
    now: () => new Date("2026-12-24T12:00:00Z"),
  });
  rt.setOnline(true);
  rt.unlockWithVaultKey(vk.value);
  await rt.hydrateUnlockedCache();

  // Pre-create one existing active bank and one archived bank.
  const existingBankRes = await rt.saveBank({ name: "Nordic Bank", archived: false });
  assert.equal(existingBankRes.ok, true);
  if (!existingBankRes.ok) return;
  const archivedBankRes = await rt.saveBank({ name: "Old Bank", archived: true });
  assert.equal(archivedBankRes.ok, true);
  await rt.whenIdle();
  const baselineStatusCalls = totalStatusCalls;

  const csv = [
    "Unassigned;Credit Cards;Card 1;;4532 0151 1283 0366;08/29;ALICE;0042;  nordic   bank ;017;",
    "Unassigned;Credit Cards;Card 2;;4111 1111 1111 1111;09/30;BOB;1234;Fresh Bank;008;",
    "Unassigned;Credit Cards;Card 3;;5500 0000 0000 0004;10/31;CAROL;5678;fresh bank;009;",
    "Unassigned;Credit Cards;Card 4;;4242 4242 4242 4242;11/32;DAVE;9012;Old Bank;010;",
  ].join("\r\n");

  const preview = await rt.previewMsecureCsv(csv, "cards.csv");
  assert.equal(preview.ok, true);
  if (!preview.ok) return;
  assert.equal(preview.summary.newBankCount, 1);

  const ids = preview.summary.candidates.map((c) => c.id);
  inImport = true;
  const commitRes = await rt.commitMsecureImport(preview.sessionId, ids, (done, total) => {
    if (done < total) {
      assert.equal(statusCallsDuringImport, 0);
    } else {
      // Right as the last record completes (before finally triggers the single sync).
      assert.equal(statusCallsDuringImport, 0);
      inImport = false;
    }
  });
  inImport = false;

  assert.equal(commitRes.ok, true);
  assert.equal(commitRes.imported, 4);
  assert.equal(commitRes.banksCreated, 1);
  // Zero sync fetches started while the 4 cards + 1 new bank were being saved.
  assert.equal(statusCallsDuringImport, 0);
  // Exactly one sync cycle triggered after the entire import completed.
  await rt.whenIdle();
  assert.equal(totalStatusCalls - baselineStatusCalls, 1);

  // Verify bank linkage, archived-bank fallback to notes, and exact PIN/CVV order.
  const entries = await rt.decryptStoredEntries();
  const cards = entries
    .filter((r) => r.opKind === "UpsertEntry")
    .flatMap((r) => {
      const d = core.decodeVaultEntry(r.plaintextJson);
      return d.ok && d.value.entryType === "PaymentCard" ? [d.value] : [];
    });
  assert.equal(cards.length, 4);

  const c1 = cards.find((c) => c.title === "Card 1")!;
  assert.equal(c1.card?.bankId, existingBankRes.bankId);
  assert.equal(c1.card?.pin, "0042");
  assert.equal(c1.card?.cvv, "017");
  assert.equal(c1.card?.notes.includes("Bank:"), false);

  const c2 = cards.find((c) => c.title === "Card 2")!;
  const c3 = cards.find((c) => c.title === "Card 3")!;
  assert.ok(c2.card?.bankId && c2.card.bankId === c3.card?.bankId);
  assert.equal(c2.card?.pin, "1234");
  assert.equal(c2.card?.cvv, "008");

  const c4 = cards.find((c) => c.title === "Card 4")!;
  assert.equal(c4.card?.bankId ?? null, null);
  assert.ok(c4.card?.notes.includes("Bank: Old Bank"));

  // Re-import: all 4 cards detected as duplicates, 0 new banks!
  const preview2 = await rt.previewMsecureCsv(csv, "cards.csv");
  assert.equal(preview2.ok, true);
  if (!preview2.ok) return;
  assert.equal(preview2.summary.duplicateCount, 4);
  assert.equal(preview2.summary.newCount, 0);
  assert.equal(preview2.summary.newBankCount, 0);
});

test("mSecure import creates real tags once and still recognizes entries imported with a Tags line", async () => {
  const { rt, core } = await createUnlockedRuntime();
  const csv = [
    "mSecure6 CSV export file",
    'One,Login,"Work, dev",Note 1,Website|2|https://one.test,Username|7|u,Password|8|synthetic-1',
    "Two,Login,work,,Website|2|https://two.test,Username|7|u,Password|8|synthetic-2",
    "Old,Login,Work,Old note,Website|2|https://old.test,Username|7|u,Password|8|synthetic-3",
  ].join("\n");
  // What the previous version saved for the last row.
  const encoded = core.validateAndEncodeVaultEntry({ schemaVersion: 1, entryType: "WebsiteLogin", title: "Old", favorite: false,
    website: { url: "https://old.test", username: "u", email: "", password: "synthetic-3", notes: "Tags: Work\nOld note" } }, {}, null);
  if (!encoded.ok) throw new Error(encoded.error);
  rt.saveEntry(crypto.randomUUID(), "UpsertEntry", encoded.value);
  await rt.whenIdle();
  const preview = await rt.previewMsecureCsv(csv, "tags.csv");
  if (!preview.ok) throw new Error(preview.code);
  assert.equal(preview.summary.duplicateCount, 1);
  const res = await rt.commitMsecureImport(preview.sessionId, preview.summary.candidates.map(c => c.id));
  assert.deepEqual([res.ok, res.imported, res.skipped], [true, 2, 1]);
  assert.deepEqual(rt.listTags().map(t => [t.name, t.count]), [["dev", 1], ["Work", 2]]);
  const again = await rt.previewMsecureCsv(csv, "tags.csv");
  assert.equal(again.ok && again.summary.duplicateCount, 3);
});

test("mSecure re-import recognizes a tagged passport that an earlier version saved as a secure note", async () => {
  const { rt, core } = await createUnlockedRuntime();
  const csv = [
    "mSecure6 CSV export file",
    "Old passport,Passport,Travel,,Number|0|4500 000001,Country|0|Russia",
    "New passport,Passport,Travel,,Number|0|4500 000002,Country|0|Russia",
  ].join("\n");
  // Exactly what the previous version wrote for the first row.
  const encoded = core.validateAndEncodeVaultEntry({ schemaVersion: 1, entryType: "SecureNote", title: "Old passport", favorite: false,
    secureNote: { body: "Type: Passport\nTags: Travel\nNumber: 4500 000001\nCountry: Russia" } }, {}, null);
  if (!encoded.ok) throw new Error(encoded.error);
  rt.saveEntry(crypto.randomUUID(), "UpsertEntry", encoded.value);
  await rt.whenIdle();
  const preview = await rt.previewMsecureCsv(csv, "passports.csv");
  if (!preview.ok) throw new Error(preview.code);
  assert.deepEqual(preview.summary.candidates.map(c => c.status), ["duplicate", "new"]);
  const res = await rt.commitMsecureImport(preview.sessionId, preview.summary.candidates.map(c => c.id));
  assert.deepEqual([res.imported, res.skipped], [1, 1]);
  const items = rt.searchVault().items;
  assert.deepEqual(items.map(i => [i.title, i.entryType]), [["New passport", "Passport"], ["Old passport", "SecureNote"]]);
  assert.equal(items[0]!.tagIds.length, 1);
});
