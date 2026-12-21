import assert from "node:assert/strict";
import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

import {
  base64ToBytes,
  bytesToBase64,
  loadClientCore,
  type ClientState,
  type protocol_OpTicket,
  type protocol_StatusSnapshot,
} from "../generated/ak0/ClientCore/ClientCore.ts";
import { loadWorkerCore } from "../generated/ak0/WorkerCore/WorkerCore.ts";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const clientWasmBytes = fs.readFileSync(
  path.join(root, "generated", "ak0", "ClientCore", "ClientCore.wasm"),
);
const workerWasmBytes = fs.readFileSync(
  path.join(root, "generated", "ak0", "WorkerCore", "WorkerCore.wasm"),
);
const kdfWasmBytes = fs.readFileSync(
  path.join(root, "generated", "ak0", "Kdf", "ak0_wasm_kdf.wasm"),
);

async function runDisposableKdf(
  password: string,
  salt: Uint8Array,
  mKib: number,
  tCost: number,
  pCost: number,
  outLen: number,
): Promise<Uint8Array> {
  const { instance } = await WebAssembly.instantiate(kdfWasmBytes, {});
  const exports = instance.exports as {
    memory: WebAssembly.Memory;
    ak0_kdf_alloc: (len: number) => number;
    ak0_kdf_free_zeroize: (ptr: number, len: number) => void;
    ak0_argon2id_derive: (
      pwdPtr: number,
      pwdLen: number,
      saltPtr: number,
      saltLen: number,
      mKib: number,
      tCost: number,
      pCost: number,
      outPtr: number,
      outLen: number,
    ) => number;
  };
  const pwdBytes = new TextEncoder().encode(password);
  const pwdPtr = exports.ak0_kdf_alloc(pwdBytes.length);
  const saltPtr = exports.ak0_kdf_alloc(salt.length);
  const outPtr = exports.ak0_kdf_alloc(outLen);
  try {
    new Uint8Array(exports.memory.buffer, pwdPtr, pwdBytes.length).set(pwdBytes);
    new Uint8Array(exports.memory.buffer, saltPtr, salt.length).set(salt);
    const rc = exports.ak0_argon2id_derive(
      pwdPtr,
      pwdBytes.length,
      saltPtr,
      salt.length,
      mKib,
      tCost,
      pCost,
      outPtr,
      outLen,
    );
    assert.equal(rc, 0, `Argon2id WASM returned error code ${rc}`);
    return new Uint8Array(exports.memory.buffer, outPtr, outLen).slice();
  } finally {
    exports.ak0_kdf_free_zeroize(pwdPtr, pwdBytes.length);
    exports.ak0_kdf_free_zeroize(saltPtr, salt.length);
    exports.ak0_kdf_free_zeroize(outPtr, outLen);
  }
}

function makeBaseState(overrides: Partial<ClientState> = {}): ClientState {
  return {
    accountId: "11111111-1111-4111-8111-111111111111",
    deviceAuthId: "22222222-2222-4222-8222-222222222222",
    mode: "Unlocked",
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
    ...overrides,
  };
}

test("Crypto (A4/A38): disposable KDF + HKDF + key wrap + 64KB entry AEAD + tamper rejection", async () => {
  const client = await loadClientCore(clientWasmBytes);
  const accountId = "11111111-1111-4111-8111-111111111111";
  const otherAccountId = "99999999-9999-4999-8999-999999999999";
  const entryId = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa";
  const salt = crypto.randomBytes(16);

  // Disposable Argon2id KDF (low cost for unit test speed; OpenSSL parity cross-check)
  const kdfOut = await runDisposableKdf("SyntheticЁMaster#2026!", salt, 256, 2, 1, 32);
  const nodeRef = crypto.argon2Sync("argon2id", {
    message: Buffer.from("SyntheticЁMaster#2026!", "utf8"),
    nonce: salt,
    memory: 256,
    passes: 2,
    parallelism: 1,
    tagLength: 32,
  });
  assert.deepEqual(Buffer.from(kdfOut), nodeRef);

  const kdfB64 = bytesToBase64(kdfOut);
  const kekRes = client.deriveAccountKek(kdfB64, accountId);
  const authRes = client.deriveAccountAuthVerifier(kdfB64, accountId);
  const otherKekRes = client.deriveAccountKek(kdfB64, otherAccountId);
  assert.equal(kekRes.ok, true);
  assert.equal(authRes.ok, true);
  assert.equal(otherKekRes.ok, true);
  if (!kekRes.ok || !authRes.ok || !otherKekRes.ok) throw new Error("unreachable");
  assert.notEqual(kekRes.value, authRes.value, "KEK and auth verifier must be domain-separated");
  assert.notEqual(kekRes.value, otherKekRes.value, "KEK must be bound to account_id");

  const vkRes = client.generateNewVaultKey();
  assert.equal(vkRes.ok, true);
  if (!vkRes.ok) throw new Error("unreachable");
  assert.equal(base64ToBytes(vkRes.value).length, 32);

  // Wrap & unwrap vault key (A38)
  const wrapped = client.wrapAccountVaultKey(kekRes.value, accountId, 1, vkRes.value);
  assert.equal(wrapped.ok, true);
  if (!wrapped.ok) throw new Error("unreachable");
  const unwrapped = client.unwrapAccountVaultKey(kekRes.value, accountId, 1, wrapped.value);
  assert.deepEqual(unwrapped, { ok: true, value: vkRes.value });

  // Wrong password_version or wrong account must fail authentication
  assert.deepEqual(
    client.unwrapAccountVaultKey(kekRes.value, accountId, 2, wrapped.value),
    { ok: false, error: "AuthFailed" },
  );
  assert.deepEqual(
    client.unwrapAccountVaultKey(kekRes.value, otherAccountId, 1, wrapped.value),
    { ok: false, error: "AuthFailed" },
  );

  // Seal & open a large 64 KB UTF-8 entry (EN + RU)
  const bigNote = JSON.stringify({
    title: "Синтетический банк Ёлка — Synthetic Test Vault",
    notes: "Я".repeat(20_000) + "A".repeat(24_000),
  });
  assert.ok(Buffer.byteLength(bigNote, "utf8") > 60_000);
  const sealed = client.sealVaultEntry(vkRes.value, accountId, 1, entryId, "UpsertEntry", bigNote);
  assert.equal(sealed.ok, true);
  if (!sealed.ok) throw new Error("unreachable");

  const opened = client.openVaultEntry(
    vkRes.value,
    accountId,
    1,
    entryId,
    "UpsertEntry",
    sealed.value,
  );
  assert.deepEqual(opened, { ok: true, value: bigNote });

  // Wrong AAD (generation, entryId, opKind, accountId) and bit-flip tamper must fail
  assert.deepEqual(
    client.openVaultEntry(vkRes.value, accountId, 2, entryId, "UpsertEntry", sealed.value),
    { ok: false, error: "AuthFailed" },
  );
  assert.deepEqual(
    client.openVaultEntry(vkRes.value, accountId, 1, entryId, "UpsertBank", sealed.value),
    { ok: false, error: "AuthFailed" },
  );
  const tamperedCt = base64ToBytes(sealed.value.ciphertext);
  tamperedCt[0] ^= 0x01;
  assert.deepEqual(
    client.openVaultEntry(vkRes.value, accountId, 1, entryId, "UpsertEntry", {
      nonce: sealed.value.nonce,
      ciphertext: bytesToBase64(tamperedCt),
    }),
    { ok: false, error: "AuthFailed" },
  );

  // UUID v4 format check
  const uuidRes = client.generateNewUuid();
  assert.equal(uuidRes.ok, true);
  if (!uuidRes.ok) throw new Error("unreachable");
  assert.match(
    uuidRes.value,
    /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/,
  );
});

test("A40 password policy boundaries & EN/RU search normalization", async () => {
  const client = await loadClientCore(clientWasmBytes);

  assert.equal(client.checkMasterPassword("Abcdefghijk1!x").ok, false); // 14
  assert.equal(client.checkMasterPassword("Abcdefghijk1!x").tooShort, true);
  assert.equal(client.checkMasterPassword("Abcdefghijkl1!x").ok, true); // 15
  assert.equal(client.checkMasterPassword("A1!" + "x".repeat(125)).ok, true); // 128
  assert.equal(client.checkMasterPassword("A1!" + "x".repeat(126)).tooLong, true); // 129
  // Cyrillic Ё uppercase + Ruble sign symbol
  assert.equal(client.checkMasterPassword("ёлкаЁжикпароль1₽").ok, true);
  // Space alone does NOT count as symbol
  const spaceOnly = client.checkMasterPassword("Abcdefghijkl 123");
  assert.equal(spaceOnly.ok, false);
  assert.equal(spaceOnly.hasSymbol, false);
  // Search normalization
  assert.equal(client.normalizeSearchText("  Сбер   Ёлка\t\nCard  "), "сбер ёлка card");
});

test("WorkerCore A5 push ordering: reversed delivery, tie-break, dedup, clock cap, delete-wins, gen mismatch", async () => {
  const worker = await loadWorkerCore(workerWasmBytes);
  const entryA = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa";
  const env = { nonce: bytesToBase64(new Uint8Array(24)), ciphertext: bytesToBase64(new Uint8Array(32)) };

  // 1. Apply 10:00 edit first
  const p1 = worker.evaluatePushBatch(
    1,
    0,
    0,
    "2026-06-01T10:05:00Z",
    [
      {
        opId: "00000001-0000-4000-8000-000000000001",
        generation: 1,
        entryId: entryA,
        opKind: "UpsertEntry",
        editedAt: "2026-06-01T10:00:00Z",
        envelope: env,
      },
    ],
    {},
    {},
  );
  assert.equal(p1.newHeadSeq, 1);
  assert.equal(p1.newContentRevision, 1);
  assert.equal(p1.results[0].status, "Applied");
  assert.equal(p1.results[0].changeSeq, 1);

  const existingMeta = {
    [entryA]: {
      entryId: entryA,
      isDeleted: false,
      effectiveAt: "2026-06-01T10:00:00Z",
      arrivedAt: "2026-06-01T10:05:00Z",
      changeSeq: 1,
    },
  };

  // 2. Reversed delivery: 09:00 edit arrives at 12:00 -> Superseded, NO seq/revision bump
  const p2 = worker.evaluatePushBatch(
    1,
    1,
    1,
    "2026-06-01T12:00:00Z",
    [
      {
        opId: "00000002-0000-4000-8000-000000000002",
        generation: 1,
        entryId: entryA,
        opKind: "UpsertEntry",
        editedAt: "2026-06-01T09:00:00Z",
        envelope: env,
      },
    ],
    existingMeta,
    {},
  );
  assert.equal(p2.results[0].status, "Superseded");
  assert.equal(p2.newHeadSeq, 1);
  assert.equal(p2.newContentRevision, 1);
  assert.equal(p2.entryWrites.length, 0);

  // 3. Equal effective_at (10:00) with later arrived_at (12:01) -> Applied (tie-break)
  const p3 = worker.evaluatePushBatch(
    1,
    1,
    1,
    "2026-06-01T12:01:00Z",
    [
      {
        opId: "00000003-0000-4000-8000-000000000003",
        generation: 1,
        entryId: entryA,
        opKind: "UpsertEntry",
        editedAt: "2026-06-01T10:00:00Z",
        envelope: env,
      },
    ],
    existingMeta,
    {},
  );
  assert.equal(p3.results[0].status, "Applied");
  assert.equal(p3.newHeadSeq, 2);

  // 4. Duplicate op_id retry (both pre-existing and repeated inside same batch) -> no seq bump
  const p4 = worker.evaluatePushBatch(
    1,
    2,
    2,
    "2026-06-01T12:02:00Z",
    [
      {
        opId: "00000001-0000-4000-8000-000000000001",
        generation: 1,
        entryId: entryA,
        opKind: "UpsertEntry",
        editedAt: "2026-06-01T10:00:00Z",
        envelope: env,
      },
      {
        opId: "00000004-0000-4000-8000-000000000004",
        generation: 1,
        entryId: entryA,
        opKind: "UpsertEntry",
        editedAt: "2026-06-01T12:02:00Z",
        envelope: env,
      },
      {
        opId: "00000004-0000-4000-8000-000000000004",
        generation: 1,
        entryId: entryA,
        opKind: "UpsertEntry",
        editedAt: "2026-06-01T12:02:00Z",
        envelope: env,
      },
    ],
    existingMeta,
    {
      "00000001-0000-4000-8000-000000000001": {
        opId: "00000001-0000-4000-8000-000000000001",
        status: "Applied",
        changeSeq: 1,
      },
    },
  );
  assert.equal(p4.results[0].status, "Applied");
  assert.equal(p4.results[0].changeSeq, 1);
  assert.equal(p4.results[1].status, "Applied");
  assert.equal(p4.results[1].changeSeq, 3);
  assert.equal(p4.results[2].status, "Applied");
  assert.equal(p4.results[2].changeSeq, 3);
  assert.equal(p4.newHeadSeq, 3);
  assert.equal(p4.newOpRecords.length, 1);

  // 5. Future clock cap + delete-wins (cannot resurrect after delete)
  const entryB = "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb";
  const p5 = worker.evaluatePushBatch(
    1,
    3,
    3,
    "2026-06-01T12:05:00Z",
    [
      {
        opId: "00000005-0000-4000-8000-000000000005",
        generation: 1,
        entryId: entryB,
        opKind: "UpsertEntry",
        editedAt: "2099-01-01T00:00:00Z", // future clock!
        envelope: env,
      },
      {
        opId: "00000006-0000-4000-8000-000000000006",
        generation: 1,
        entryId: entryB,
        opKind: "DeleteEntry",
        editedAt: "2026-06-01T08:00:00Z", // earlier editedAt, delete STILL wins!
        envelope: null,
      },
      {
        opId: "00000007-0000-4000-8000-000000000007",
        generation: 1,
        entryId: entryB,
        opKind: "UpsertEntry",
        editedAt: "2026-06-01T12:05:00Z", // post-delete edit must return Deleted!
        envelope: env,
      },
    ],
    {},
    {},
  );
  assert.equal(p5.entryWrites[0].effectiveAt, "2026-06-01T12:05:00Z", "future editedAt must cap to arrivedAt");
  assert.equal(p5.results[1].status, "Applied");
  assert.equal(p5.entryWrites[1].isDeleted, true);
  assert.equal(p5.results[2].status, "Deleted");
  assert.equal(p5.newHeadSeq, 5);

  // 6. Generation mismatch
  const p6 = worker.evaluatePushBatch(
    2,
    10,
    10,
    "2026-06-01T12:10:00Z",
    [
      {
        opId: "00000008-0000-4000-8000-000000000008",
        generation: 1,
        entryId: entryA,
        opKind: "UpsertEntry",
        editedAt: "2026-06-01T12:10:00Z",
        envelope: env,
      },
    ],
    {},
    {},
  );
  assert.equal(p6.generationMismatch, 2);
  assert.equal(p6.results[0].status, "GenerationMismatch");
  assert.equal(p6.newHeadSeq, 10);
});

test("WorkerCore restore activation (A18/A22), §4 post-TTL resolution, and §3 status precedence", async () => {
  const worker = await loadWorkerCore(workerWasmBytes);
  const ticket: protocol_OpTicket = {
    accountId: "11111111-1111-4111-8111-111111111111",
    opId: "33333333-3333-4333-8333-333333333333",
    opKind: "Restore",
    baseGeneration: 1,
    baseContentRevision: 5,
    basePasswordVersion: 1,
    expiresAt: "2026-06-01T12:30:00Z",
  };

  assert.deepEqual(
    worker.evaluateRestoreActivation(1, 5, 10, 10, ticket, null, "2026-06-01T12:05:00Z"),
    { kind: "Activate", newGeneration: 2 },
  );
  assert.deepEqual(
    worker.evaluateRestoreActivation(1, 6, 10, 10, ticket, null, "2026-06-01T12:05:00Z"),
    { kind: "RevisionChanged", currentContentRevision: 6 },
  );
  assert.deepEqual(
    worker.evaluateRestoreActivation(1, 5, 9, 10, ticket, null, "2026-06-01T12:05:00Z"),
    { kind: "IncompleteStaging", stagedCount: 9, expectedCount: 10 },
  );
  assert.deepEqual(
    worker.evaluateRestoreActivation(1, 5, 10, 10, ticket, null, "2026-06-01T12:31:00Z"),
    { kind: "Expired" },
  );
  assert.deepEqual(
    worker.evaluateRestoreActivation(2, 5, 10, 10, ticket, "Committed", "2026-06-01T12:06:00Z"),
    { kind: "AlreadyCommitted", newGeneration: 2 },
  );
  assert.deepEqual(
    worker.evaluateRestoreActivation(1, 5, 10, 10, ticket, "DefinitivelyNotCommitted", "2026-06-01T12:06:00Z"),
    { kind: "AlreadyCancelled" },
  );

  // §4 Post-TTL resolution (30-day outcome row pruned => recordedOutcome = null, resolved from O(1) account fields!)
  assert.deepEqual(
    worker.evaluateOpResolution(
      ticket,
      null,
      2,
      ticket.opId,
      1,
      null,
      "2026-08-01T00:00:00Z",
    ),
    { kind: "ReturnOutcome", outcome: "Committed", newGeneration: 2 },
  );
  assert.deepEqual(
    worker.evaluateOpResolution(
      ticket,
      null,
      2,
      "44444444-4444-4444-8444-444444444444",
      1,
      null,
      "2026-08-01T00:00:00Z",
    ),
    { kind: "ReturnOutcome", outcome: "Superseded", newGeneration: 2 },
  );
  // Active unrecorded restore -> A22 automatic cancellation
  assert.deepEqual(
    worker.evaluateOpResolution(ticket, null, 1, null, 1, null, "2026-06-01T12:10:00Z"),
    { kind: "RecordCancellationAndCleanup" },
  );

  // §3 Status precedence: AccountDeleted > DeviceRevoked > Disabled > PasswordVersionChanged > Active
  assert.equal(
    worker.evaluateStatusCheck(false, true, true, false, 1, 2, 1, 0, 0, 1, 0).status,
    "AccountDeleted",
  );
  assert.equal(
    worker.evaluateStatusCheck(true, false, true, false, 1, 2, 1, 0, 0, 1, 0).status,
    "DeviceRevoked",
  );
  assert.equal(
    worker.evaluateStatusCheck(true, false, false, false, 1, 2, 1, 0, 0, 1, 0).status,
    "Disabled",
  );
  assert.equal(
    worker.evaluateStatusCheck(true, false, false, true, 1, 2, 1, 0, 0, 1, 0).status,
    "PasswordVersionChanged",
  );
  assert.equal(
    worker.evaluateStatusCheck(true, false, false, true, 2, 2, 1, 7, 7, 1, 5).status,
    "Active",
  );
});

test("ClientCore emit/receive: save -> lock CancelOp + epoch fence + authoritative wipe notice (A10/A20)", async () => {
  const client = await loadClientCore(clientWasmBytes);
  const vk = client.generateNewVaultKey();
  assert.equal(vk.ok, true);
  if (!vk.ok) throw new Error("unreachable");

  let st = makeBaseState();
  // Save entry while unlocked -> emits CommitLocalSave with encrypted envelope
  const r1 = client.clientStep(st, {
    kind: "SaveEntryRequested",
    entryId: "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa",
    opKind: "UpsertEntry",
    plaintextJson: JSON.stringify({ title: "Synthetic Email" }),
    vaultKey: vk.value,
    nowUtc: "2026-06-01T10:00:00Z",
  });
  st = r1.nextState;
  assert.equal(r1.effects.length, 1);
  assert.equal(r1.effects[0].kind, "CommitLocalSave");
  if (r1.effects[0].kind !== "CommitLocalSave") throw new Error("unreachable");
  const commitOpId = r1.effects[0].opId;
  assert.ok(r1.effects[0].syncOp.envelope);

  // IDB commit finishes -> starts FetchStatus
  const r2 = client.clientStep(st, {
    kind: "IdbCommitFinished",
    opId: commitOpId,
    epoch: st.sessionEpoch,
    ok: true,
    outboxCount: 1,
    outboxMaxSeq: 1,
  });
  st = r2.nextState;
  assert.equal(r2.effects[0].kind, "FetchStatus");
  const syncOpId = st.activeSyncOpId!;
  const oldEpoch = st.sessionEpoch;

  // User locks mid-sync -> emits CancelOp(syncOpId) + ClearVaultMemory, bumps sessionEpoch
  const r3 = client.clientStep(st, { kind: "LockRequested" });
  st = r3.nextState;
  assert.equal(st.mode, "Locked");
  assert.equal(st.sessionEpoch, oldEpoch + 1);
  assert.deepEqual(r3.effects, [
    { kind: "CancelOp", opId: syncOpId },
    { kind: "ClearVaultMemory" },
  ]);

  // Late non-authoritative status reply from old epoch is fenced out
  const activeSnap: protocol_StatusSnapshot = {
    status: "Active",
    activeGeneration: 1,
    headSeq: 0,
    contentRevision: 0,
    passwordVersion: 1,
    minSyncVersion: 1,
    coveredServerSeq: 0,
  };
  const r4 = client.clientStep(st, {
    kind: "StatusCheckResult",
    opId: syncOpId,
    epoch: oldEpoch,
    snapshot: activeSnap,
    networkError: false,
  });
  assert.equal(r4.effects.length, 0);

  // Authoritative AccountDeleted notice STILL triggers WipeAccountLocal even from old epoch (A10/A20)
  const r5 = client.clientStep(st, {
    kind: "StatusCheckResult",
    opId: syncOpId,
    epoch: oldEpoch,
    snapshot: { ...activeSnap, status: "AccountDeleted" },
    networkError: false,
  });
  assert.equal(r5.nextState.mode, "Wiping");
  assert.ok(r5.effects.some((e) => e.kind === "WipeAccountLocal"));
});

test("ClientCore A17/A22 restore unknown outcome & A43 password-change lock", async () => {
  const client = await loadClientCore(clientWasmBytes);
  const restoreTicket: protocol_OpTicket = {
    accountId: "11111111-1111-4111-8111-111111111111",
    opId: "33333333-3333-4333-8333-333333333333",
    opKind: "Restore",
    baseGeneration: 1,
    baseContentRevision: 2,
    basePasswordVersion: 1,
    expiresAt: "2026-06-01T12:30:00Z",
  };

  // A17: Submit restore -> RestoreReadOnly, survives lock & unlock, blocks edits
  let st = makeBaseState();
  st = client.clientStep(st, { kind: "RestoreSubmitted", ticket: restoreTicket }).nextState;
  assert.equal(st.mode, "RestoreReadOnly");
  st = client.clientStep(st, {
    kind: "RestoreActivateReply",
    opId: 1,
    epoch: st.sessionEpoch,
    outcome: "StillUnknown",
    newGeneration: null,
  }).nextState;
  assert.equal(st.mode, "RestoreReadOnly");
  // Lock & unlock -> still RestoreReadOnly!
  st = client.clientStep(st, { kind: "LockRequested" }).nextState;
  assert.equal(st.mode, "Locked");
  st = client.clientStep(st, { kind: "UnlockSucceeded" }).nextState;
  assert.equal(st.mode, "RestoreReadOnly");
  // Edits blocked
  const blocked = client.clientStep(st, {
    kind: "DeleteEntryRequested",
    entryId: "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa",
    nowUtc: "2026-06-01T12:05:00Z",
  });
  assert.deepEqual(blocked.effects, [{ kind: "NotifyUser", code: "edits_blocked" }]);

  // A22: Resolve to DefinitivelyNotCommitted -> unlocks writes again without losing local data
  const resolvedCancel = client.clientStep(st, {
    kind: "ResolvePendingOpReply",
    opId: 9,
    epoch: st.sessionEpoch,
    outcome: "DefinitivelyNotCommitted",
    newGeneration: null,
    newPasswordVersion: null,
  });
  assert.equal(resolvedCancel.nextState.mode, "Unlocked");
  assert.equal(resolvedCancel.nextState.pendingOp ?? null, null);

  // A43: Uncertain password change locks immediately & refuses auto-unlock
  const pwTicket: protocol_OpTicket = { ...restoreTicket, opKind: "PasswordChange" };
  let pwSt = makeBaseState();
  pwSt = client.clientStep(pwSt, { kind: "PasswordChangeSubmitted", ticket: pwTicket }).nextState;
  const unk = client.clientStep(pwSt, {
    kind: "PasswordChangeReply",
    opId: 1,
    epoch: pwSt.sessionEpoch,
    outcome: "StillUnknown",
    newPasswordVersion: null,
  });
  pwSt = unk.nextState;
  assert.equal(pwSt.mode, "PasswordChangeUnknown");
  assert.ok(unk.effects.some((e) => e.kind === "ClearVaultMemory"));
  // Unlock blocked while PasswordChangeUnknown
  assert.equal(client.clientStep(pwSt, { kind: "UnlockSucceeded" }).nextState.mode, "PasswordChangeUnknown");
  // Resolution to Committed moves to Locked (NEVER Unlocked) and resets device auth
  const pwDone = client.clientStep(pwSt, {
    kind: "ResolvePendingOpReply",
    opId: 2,
    epoch: pwSt.sessionEpoch,
    outcome: "Committed",
    newGeneration: null,
    newPasswordVersion: 2,
  });
  assert.equal(pwDone.nextState.mode, "Locked");
  assert.equal(pwDone.nextState.passwordVersion, 2);
  assert.ok(pwDone.effects.some((e) => e.kind === "ResetDeviceAuthEnrollment"));
});

test("§5 Backup coverage watermark: Laptop exports at 10 while Phone pushes 11 (Zoom Out #5)", async () => {
  const client = await loadClientCore(clientWasmBytes);
  // Phone has synced up to server seq 11; laptop exported seq 10
  const phoneState = makeBaseState({
    generation: 1,
    lastSeq: 11,
    latestSavedServerSeq: 11,
    serverCoveredSeq: 10,
    outboxCount: 0,
  });
  assert.equal(client.clientIsBackupCovered(phoneState), false, "seq 11 is NOT covered by export at 10");

  // Once laptop exports seq 11 and server_covered_seq reaches 11 -> covered
  assert.equal(
    client.clientIsBackupCovered({ ...phoneState, serverCoveredSeq: 11 }),
    true,
  );

  // If phone has unsynced local edit (outboxMaxSeq=2), server coverage alone is NOT enough
  const dirtyPhone = { ...phoneState, serverCoveredSeq: 11, outboxCount: 1, outboxMaxSeq: 2 };
  assert.equal(client.clientIsBackupCovered(dirtyPhone), false);

  // Local export on phone covering outboxMaxSeq=2 and exportedServerSeq=11 -> covered
  assert.equal(
    client.clientIsBackupCovered({
      ...dirtyPhone,
      localExport: { generation: 1, exportedServerSeq: 11, includedOutboxMaxSeq: 2 },
    }),
    true,
  );
});
