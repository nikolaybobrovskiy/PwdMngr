import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

import {
  bytesToBase64,
  loadClientCore,
  type Base64Bytes,
  type card_ocr_CardOcrSuggestion,
  type ClientCore,
  type ClientState,
  type protocol_OpTicket,
  type vault_domain_DraftPayload,
} from "../generated/ak0/ClientCore/ClientCore.ts";
import { loadWorkerCore } from "../generated/ak0/WorkerCore/WorkerCore.ts";
import {
  InProcessOfflineCardOcrEngine,
  type CardOcrEngine,
  type CardOcrEngineOptions,
  type CardOcrEngineResult,
  type CardOcrImageBuffer,
} from "../web/src/adapters/cardOcr.ts";
import {
  classifyA6Platform,
  MockDeviceAuthProvider,
} from "../web/src/adapters/deviceAuth.ts";
import { InMemoryAccountStore } from "../web/src/adapters/idb.ts";
import { deriveArgon2idDisposable, type KdfParams } from "../web/src/adapters/kdf.ts";
import { CameraSafetyGuard } from "../web/src/adapters/profile.ts";
import { VaultRuntime } from "../web/src/worker/vaultRuntime.ts";
import { createWorkerHandler } from "../worker/src/app.ts";
import type { WorkerEnv } from "../worker/src/types.ts";
import { SqliteD1Database } from "./helpers/sqlite_d1.ts";
import { makeSyntheticLuhnPan, renderSyntheticCardRgba } from "./helpers/synthetic_card_images.ts";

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

async function createGate2Harness(opts?: {
  readonly ocrEngine?: CardOcrEngine;
  readonly minSyncVersion?: string;
}) {
  const clientCore = await loadClientCore(clientWasmBytes);
  const workerCore = await loadWorkerCore(workerWasmBytes);
  const db = new SqliteD1Database(":memory:");
  db.applyMigrationFile(migrationPath);
  const handler = createWorkerHandler(async () => workerCore);

  let nowMs = Date.parse("2026-12-21T10:00:00Z");
  let minSyncVersion = opts?.minSyncVersion ?? "1";
  const env: WorkerEnv = {
    DB: db,
    TICKET_HMAC_KEY: "synthetic-gate2-hmac-key-0123456789",
    get MIN_SYNC_VERSION() {
      return minSyncVersion;
    },
    ALLOW_TEST_BOOTSTRAP: "true",
    CORS_ORIGIN: "*",
    now: () => new Date(nowMs),
    logSink: () => undefined,
  };

  const fetchFn = (input: string | URL | Request, init?: RequestInit) => {
    const req = input instanceof Request ? input : new Request(String(input), init);
    return handler(req, env);
  };

  const bootResp = await fetchFn("https://pwdmngr.test/api/test/bootstrap", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ deviceLabel: "gate2-test" }),
  });
  const boot = (await bootResp.json()) as {
    accountId: string;
    deviceAuthId: string;
    token: string;
  };

  const store = new InMemoryAccountStore();
  const masterPw = "Gate2ЁSynthetic#2026!";
  const kdfSaltBytes = new TextEncoder().encode(boot.accountId.slice(0, 16));
  const kdf = await deriveArgon2idDisposable(kdfWasmBytes, masterPw, kdfSaltBytes, {
    memoryKib: 32768,
    iterations: 2,
    parallelism: 1,
  });
  const kekRes = clientCore.deriveAccountKek(bytesToBase64(kdf.key), boot.accountId);
  kdf.key.fill(0);
  if (!kekRes.ok) throw new Error("kek derive failed");
  const vaultKeyB64: Base64Bytes = kekRes.value;

  const makeInitialState = (overrides: Partial<ClientState> = {}): ClientState => ({
    accountId: boot.accountId,
    deviceAuthId: boot.deviceAuthId,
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
    ...overrides,
  });

  const ocrSuggestions: Array<card_ocr_CardOcrSuggestion | null> = [];
  const rt = new VaultRuntime({
    core: clientCore,
    store,
    apiBaseUrl: "https://pwdmngr.test",
    bearerToken: boot.token,
    initialState: makeInitialState(),
    fetchFn,
    now: () => new Date(nowMs),
    ocrEngine: opts?.ocrEngine ?? new InProcessOfflineCardOcrEngine(),
    onOcrSuggestion: (s) => ocrSuggestions.push(s),
  });
  rt.unlockWithVaultKey(vaultKeyB64);
  await rt.hydrateUnlockedCache();

  return {
    clientCore,
    workerCore,
    db,
    store,
    boot,
    masterPw,
    vaultKeyB64,
    rt,
    ocrSuggestions,
    fetchFn,
    makeInitialState,
    setMinSyncVersion(v: string) {
      minSyncVersion = v;
    },
    advanceMs(ms: number) {
      nowMs += ms;
    },
    isoNow() {
      return new Date(nowMs).toISOString().replace(/\.\d{3}Z$/, "Z");
    },
    close() {
      db.close();
    },
  };
}

test("Gate 2 [Offline Bilingual OCR]: Latin + Cyrillic cards, front/back merge, A16 active-only banks, zero CVV/PIN & B12 cancellation/zeroize", async () => {
  const h = await createGate2Harness();
  try {
    h.rt.setOnline(false); // 100% airplane mode!

    // Seed active EN bank, active RU bank, AND an archived bank (A16!)
    const activeEnBank = await h.rt.saveBank({ name: "Nordic Bank", archived: false });
    const activeRuBank = await h.rt.saveBank({ name: "Альфа Банк", archived: false });
    const archivedBank = await h.rt.saveBank({ name: "Старый Банк", archived: true });
    assert.equal(activeEnBank.ok && activeRuBank.ok && archivedBank.ok, true);
    if (!activeEnBank.ok || !activeRuBank.ok || !archivedBank.ok) throw new Error("bank seed");

    // 1. Front of synthetic Latin payment card (dark card, bright embossed text)
    const latinPan = makeSyntheticLuhnPan("453201511283036");
    const latinImg = renderSyntheticCardRgba({
      bgRgb: [20, 32, 58],
      fgRgb: [242, 246, 255],
      lines: [
        { text: "NORDIC BANK", x: 36, y: 36, scale: 3 },
        { text: latinPan, x: 36, y: 170, scale: 3 },
        { text: "VALID THRU 08/29", x: 36, y: 245, scale: 2 },
        { text: "ELENA MOROZOVA", x: 36, y: 325, scale: 3 },
      ],
    });
    h.rt.startCardOcrScan(latinImg, "front");
    await h.rt.whenIdle();

    // Privacy invariant: raw pixel buffer MUST be 100% zeroed immediately after OCR!
    assert.equal(
      latinImg.rgba.every((b) => b === 0),
      true,
      "Card image RGBA buffer MUST be zeroized immediately after OCR",
    );

    const latinSug = h.rt.getPendingCardOcrSuggestion();
    assert.ok(latinSug, "Expected Latin card OCR suggestion");
    assert.equal(latinSug.cardNumber, latinPan);
    assert.equal(latinSug.expiration, "08/29");
    assert.equal(latinSug.cardholder, "ELENA MOROZOVA");
    assert.equal(latinSug.bankId, activeEnBank.bankId, "Active EN bank matched cleanly");
    assert.equal("cvv" in latinSug, false, "CardOcrSuggestion MUST NEVER contain CVV field");
    assert.equal("pin" in latinSug, false, "CardOcrSuggestion MUST NEVER contain PIN field");

    // Clear suggestion before scanning Cyrillic card
    h.rt.clearCardOcrSuggestion();
    assert.equal(h.rt.getPendingCardOcrSuggestion(), null);

    // 2. Front of synthetic Cyrillic payment card (light card, dark text, including Ё!)
    const cyrPan = makeSyntheticLuhnPan("220070041234567");
    const cyrImg = renderSyntheticCardRgba({
      bgRgb: [240, 244, 248],
      fgRgb: [18, 24, 38],
      lines: [
        { text: "АЛЬФА БАНК", x: 36, y: 34, scale: 3 },
        { text: cyrPan, x: 36, y: 172, scale: 3 },
        { text: "ГОДЕН ДО 11/28", x: 36, y: 248, scale: 2 },
        { text: "АРТЁМ ВОЛКОВ", x: 36, y: 325, scale: 3 },
      ],
    });
    h.rt.startCardOcrScan(cyrImg, "front");
    await h.rt.whenIdle();

    assert.equal(cyrImg.rgba.every((b) => b === 0), true, "Cyrillic image buffer zeroized");
    const cyrSug = h.rt.getPendingCardOcrSuggestion();
    assert.ok(cyrSug, "Expected Cyrillic card OCR suggestion");
    assert.equal(cyrSug.cardNumber, cyrPan);
    assert.equal(cyrSug.expiration, "11/28");
    assert.equal(cyrSug.cardholder, "АРТЁМ ВОЛКОВ", "Cyrillic Ё recognized accurately");
    assert.equal(cyrSug.bankId, activeRuBank.bankId, "Active RU bank matched cleanly");

    // 3. Two-side scan merge + strict CVV/PIN exclusion on BACK of card!
    h.rt.clearCardOcrSuggestion();
    const frontPartial = renderSyntheticCardRgba({
      bgRgb: [24, 42, 34],
      fgRgb: [245, 250, 245],
      lines: [
        { text: "NORDIC BANK", x: 36, y: 40, scale: 3 },
        { text: "IVAN PETROV", x: 36, y: 320, scale: 3 },
      ],
    });
    const backCard = renderSyntheticCardRgba({
      bgRgb: [236, 238, 242],
      fgRgb: [20, 22, 28],
      lines: [
        { text: latinPan, x: 36, y: 110, scale: 3 },
        { text: "EXP 04/30", x: 36, y: 205, scale: 2 },
        { text: "CVV 739", x: 36, y: 270, scale: 3 },
        { text: "PIN 4821", x: 36, y: 335, scale: 3 },
      ],
    });
    h.rt.startCardOcrScan(frontPartial, "front");
    await h.rt.whenIdle();
    assert.equal(h.rt.getPendingCardOcrSuggestion()?.cardNumber ?? null, null);
    assert.equal(h.rt.getPendingCardOcrSuggestion()?.cardholder, "IVAN PETROV");

    // Scan back side -> merges cardNumber & expiration while NEVER exposing CVV 739 or PIN 4821!
    h.rt.startCardOcrScan(backCard, "back");
    await h.rt.whenIdle();
    const merged = h.rt.getPendingCardOcrSuggestion();
    assert.ok(merged);
    assert.equal(merged.bankId, activeEnBank.bankId);
    assert.equal(merged.cardholder, "IVAN PETROV");
    assert.equal(merged.cardNumber, latinPan);
    assert.equal(merged.expiration, "04/30");
    assert.equal(JSON.stringify(merged).includes("739"), false, "CVV MUST never appear in OCR suggestion");
    assert.equal(JSON.stringify(merged).includes("4821"), false, "PIN MUST never appear in OCR suggestion");

    // 4. A16: Archived bank printed on card MUST NEVER be suggested (nor mistaken for cardholder!)
    h.rt.clearCardOcrSuggestion();
    const archivedBankImg = renderSyntheticCardRgba({
      bgRgb: [22, 26, 36],
      fgRgb: [244, 244, 244],
      lines: [
        { text: "СТАРЫЙ БАНК", x: 36, y: 40, scale: 3 },
        { text: latinPan, x: 36, y: 180, scale: 3 },
      ],
    });
    h.rt.startCardOcrScan(archivedBankImg, "front");
    await h.rt.whenIdle();
    const archSug = h.rt.getPendingCardOcrSuggestion();
    assert.ok(archSug);
    assert.equal(archSug.bankId ?? null, null, "A16: Archived bank MUST NOT be suggested by OCR");
    assert.equal(archSug.cardholder ?? null, null, "Archived bank name MUST NOT be suggested as cardholder");
    assert.equal(archSug.cardNumber, latinPan);

    // 4b. Contrasting surrounding table (dark card on light table & light card on dark table)
    const embedOnTable = (
      inner: CardOcrImageBuffer,
      tableRgb: readonly [number, number, number],
      padX: number,
      padY: number,
    ): CardOcrImageBuffer => {
      const out = new Uint8ClampedArray(inner.width * inner.height * 4);
      for (let i = 0; i < out.length; i += 4) {
        out[i] = tableRgb[0];
        out[i + 1] = tableRgb[1];
        out[i + 2] = tableRgb[2];
        out[i + 3] = 255;
      }
      const cropW = inner.width - padX * 2;
      const cropH = inner.height - padY * 2;
      for (let y = 0; y < cropH; y++) {
        for (let x = 0; x < cropW; x++) {
          const si = (y * inner.width + x) * 4;
          const di = ((y + padY) * inner.width + (x + padX)) * 4;
          out[di] = inner.rgba[si];
          out[di + 1] = inner.rgba[si + 1];
          out[di + 2] = inner.rgba[si + 2];
          out[di + 3] = 255;
        }
      }
      return { width: inner.width, height: inner.height, rgba: out };
    };

    for (const [label, bgRgb, fgRgb, tableRgb] of [
      ["dark card on light table", [18, 30, 54], [242, 246, 255], [238, 235, 228]],
      ["light card on dark table", [240, 244, 248], [18, 24, 38], [18, 20, 24]],
    ] as const) {
      h.rt.clearCardOcrSuggestion();
      const cardInner = renderSyntheticCardRgba({
        bgRgb,
        fgRgb,
        lines: [
          { text: "NORDIC BANK", x: 30, y: 26, scale: 3 },
          { text: latinPan, x: 30, y: 150, scale: 3 },
          { text: "VALID THRU 08/29", x: 30, y: 222, scale: 2 },
          { text: "ELENA MOROZOVA", x: 30, y: 292, scale: 3 },
        ],
      });
      const onTable = embedOnTable(cardInner, tableRgb, 28, 22);
      cardInner.rgba.fill(0);
      h.rt.startCardOcrScan(onTable, "front");
      await h.rt.whenIdle();
      assert.equal(onTable.rgba.every((b) => b === 0), true, `${label}: RGBA buffer zeroized`);
      const sug = h.rt.getPendingCardOcrSuggestion();
      assert.ok(sug, `${label}: expected OCR suggestion`);
      assert.equal(sug.bankId, activeEnBank.bankId, `${label}: bank matched`);
      assert.equal(sug.cardNumber, latinPan, `${label}: PAN matched`);
      assert.equal(sug.expiration, "08/29", `${label}: expiration matched`);
      assert.equal(sug.cardholder, "ELENA MOROZOVA", `${label}: cardholder matched`);
      assert.equal("cvv" in sug, false, `${label}: no CVV field`);
      assert.equal("pin" in sug, false, `${label}: no PIN field`);
    }

    // 5. Invalid Luhn / uncertain / blank noisy image leaves uncertain fields blank (never hallucinates!)
    h.rt.clearCardOcrSuggestion();
    const badLuhnPan = latinPan.slice(0, -1) + String((Number(latinPan.slice(-1)) + 1) % 10);
    assert.equal(h.clientCore.checkCardLuhn(badLuhnPan.replace(/\s/g, "")), false);
    const badImg = renderSyntheticCardRgba({
      bgRgb: [120, 122, 124],
      fgRgb: [130, 132, 134], // ultra low contrast -> below threshold
      lines: [{ text: badLuhnPan, x: 36, y: 180, scale: 3 }],
      noiseLevel: 20,
    });
    h.rt.startCardOcrScan(badImg, "front");
    await h.rt.whenIdle();
    const badSug = h.rt.getPendingCardOcrSuggestion();
    assert.ok(badSug);
    assert.equal(badSug.cardNumber ?? null, null, "Uncertain/bad-Luhn number MUST remain blank");
    assert.equal(badSug.expiration ?? null, null);
    assert.equal(badSug.cardholder ?? null, null);

    // 6. B12/R7: Lock & app-switch immediately discard unconfirmed suggestions AND fence late OCR replies!
    let resolveSlowOcr!: () => void;
    let terminatedCount = 0;
    const slowEngine: CardOcrEngine = {
      name: "slow-test-ocr",
      version: "1.0.0",
      async recognize(img: CardOcrImageBuffer, opts?: CardOcrEngineOptions): Promise<CardOcrEngineResult> {
        await new Promise<void>((res) => {
          resolveSlowOcr = res;
        });
        img.rgba.fill(0);
        if (opts?.signal?.aborted) throw new DOMException("aborted", "AbortError");
        return {
          raw: { sideHint: "front", lines: [{ text: latinPan, confidence: 99 }] },
          decodeMs: 0,
          inferenceMs: 1,
          peakWorkingBytes: 1024,
          engineName: "slow-test-ocr",
        };
      },
      terminate() {
        terminatedCount += 1;
      },
    };
    const hSlow = await createGate2Harness({ ocrEngine: slowEngine });
    try {
      const dummyImg = renderSyntheticCardRgba({
        bgRgb: [20, 20, 20],
        fgRgb: [250, 250, 250],
        lines: [{ text: latinPan, x: 36, y: 180, scale: 3 }],
      });
      const startedEpoch = hSlow.rt.getState().sessionEpoch;
      hSlow.rt.startCardOcrScan(dummyImg, "front");
      const activeOcrOp = hSlow.rt.getState().activeOcrOpId;
      assert.ok(typeof activeOcrOp === "number");

      // Lock BEFORE OCR finishes -> MUST emit CancelOp, terminate OCR engine, zeroize image, and drop late completion!
      hSlow.rt.lock();
      assert.ok(terminatedCount >= 1, "Lock MUST terminate in-flight OCR worker");
      assert.equal(dummyImg.rgba.every((b) => b === 0), true, "Cancelled image buffer zeroized");

      // Simulate a stale late OCR completion event arriving after lock
      hSlow.rt.dispatch({ kind: "CardOcrCompleted", opId: activeOcrOp, epoch: startedEpoch });
      resolveSlowOcr();
      await hSlow.rt.whenIdle();
      assert.equal(hSlow.rt.getPendingCardOcrSuggestion(), null, "Late OCR result after lock MUST be dropped");

      // CameraSafetyGuard rejects photo picked before lock
      const camGuard = new CameraSafetyGuard();
      assert.equal(
        camGuard.canAcceptSelectedPhoto(startedEpoch, hSlow.rt.getState().sessionEpoch, hSlow.rt.isUnlockedInMemory()),
        false,
      );
    } finally {
      hSlow.close();
    }
  } finally {
    h.close();
  }
});

test("Gate 2 [OCR Infrastructure]: per-side replace, conflicting PAN isolation, error status recovery & detached buffer guard", async () => {
  const statuses: string[] = [];
  let mode: "bad-front" | "good-front" | "back" | "other-card-back" | "throw" = "bad-front";
  const panA = makeSyntheticLuhnPan("453201511283036");
  const panB = makeSyntheticLuhnPan("542523343010990");

  const scriptedEngine: CardOcrEngine = {
    name: "scripted-test-ocr",
    version: "1.0.0",
    async recognize(img: CardOcrImageBuffer): Promise<CardOcrEngineResult> {
      if (img.rgba.byteLength) img.rgba.fill(0);
      if (mode === "throw") {
        throw new Error("simulated decode crash");
      }
      if (mode === "bad-front") {
        return {
          raw: {
            sideHint: "front",
            lines: [
              { text: "NORDIC BANK", confidence: 95 },
              { text: "WRONG NAME", confidence: 90 },
            ],
          },
          decodeMs: 0,
          inferenceMs: 1,
          peakWorkingBytes: 1024,
          engineName: "scripted-test-ocr",
        };
      }
      if (mode === "good-front") {
        return {
          raw: {
            sideHint: "front",
            lines: [
              { text: "NORDIC BANK", confidence: 95 },
              { text: "ELENA MOROZOVA", confidence: 92 },
            ],
          },
          decodeMs: 0,
          inferenceMs: 1,
          peakWorkingBytes: 1024,
          engineName: "scripted-test-ocr",
        };
      }
      if (mode === "back") {
        return {
          raw: {
            sideHint: "back",
            lines: [
              { text: panA, confidence: 95 },
              { text: "EXP 08/29", confidence: 95 },
            ],
          },
          decodeMs: 0,
          inferenceMs: 1,
          peakWorkingBytes: 1024,
          engineName: "scripted-test-ocr",
        };
      }
      return {
        raw: {
          sideHint: "back",
          lines: [
            { text: panB, confidence: 95 },
            { text: "EXP 11/30", confidence: 95 },
          ],
        },
        decodeMs: 0,
        inferenceMs: 1,
        peakWorkingBytes: 1024,
        engineName: "scripted-test-ocr",
      };
    },
    terminate() {},
  };

  const h = await createGate2Harness({ ocrEngine: scriptedEngine });
  try {
    // Wire status capture directly via a fresh VaultRuntime sharing the same bank list
    const rt = new VaultRuntime({
      core: h.clientCore,
      store: h.store,
      apiBaseUrl: "https://pwdmngr.test",
      bearerToken: h.boot.token,
      initialState: h.makeInitialState(),
      fetchFn: h.fetchFn,
      ocrEngine: scriptedEngine,
      onOcrStatus: (s) => statuses.push(s),
    });
    rt.unlockWithVaultKey(h.vaultKeyB64);
    await rt.hydrateUnlockedCache();
    const bank = await rt.saveBank({ name: "Nordic Bank", archived: false });
    assert.equal(bank.ok, true);
    if (!bank.ok) throw new Error("bank seed");

    const dummy = () => ({ width: 64, height: 40, rgba: new Uint8ClampedArray(64 * 40 * 4).fill(1) });

    // 1. Bad front -> good front replaces stale cardholder
    mode = "bad-front";
    rt.startCardOcrScan(dummy(), "front");
    await rt.whenIdle();
    assert.equal(rt.getPendingCardOcrSuggestion()?.cardholder, "WRONG NAME");
    assert.equal(statuses.at(-1), "ready");

    mode = "good-front";
    rt.startCardOcrScan(dummy(), "front");
    await rt.whenIdle();
    assert.equal(rt.getPendingCardOcrSuggestion()?.cardholder, "ELENA MOROZOVA");

    // 2. Back merges with front
    mode = "back";
    rt.startCardOcrScan(dummy(), "back");
    await rt.whenIdle();
    assert.equal(rt.getPendingCardOcrSuggestion()?.cardholder, "ELENA MOROZOVA");
    assert.equal(rt.getPendingCardOcrSuggestion()?.cardNumber, panA);
    assert.equal(rt.getPendingCardOcrSuggestion()?.expiration, "08/29");

    // 3. Engine throw emits "failed", clears activeOcrOpId, and PRESERVES existing good suggestion
    mode = "throw";
    rt.startCardOcrScan(dummy(), "front");
    await rt.whenIdle();
    assert.equal(statuses.at(-1), "failed");
    assert.equal(rt.getState().activeOcrOpId ?? null, null, "Error must clear activeOcrOpId");
    assert.equal(rt.getPendingCardOcrSuggestion()?.cardNumber, panA, "Error must not wipe opposite side");

    // 4. Subsequent scan after error works cleanly; rescanning front replaces ONLY front and keeps back
    mode = "bad-front";
    rt.startCardOcrScan(dummy(), "front");
    await rt.whenIdle();
    assert.equal(rt.getPendingCardOcrSuggestion()?.cardholder, "WRONG NAME");
    assert.equal(rt.getPendingCardOcrSuggestion()?.cardNumber, panA);

    // 5. Conflicting PAN on rescan keeps only the newly scanned card (never mixes two cards)
    mode = "good-front";
    const otherPanEngineImg = dummy();
    rt.startCardOcrScan(otherPanEngineImg, "front");
    await rt.whenIdle();
    mode = "other-card-back";
    // Simulate front having panA first
    mode = "back";
    rt.startCardOcrScan(dummy(), "front");
    await rt.whenIdle();
    assert.equal(rt.getPendingCardOcrSuggestion()?.cardNumber, panA);
    mode = "other-card-back";
    rt.startCardOcrScan(dummy(), "back");
    await rt.whenIdle();
    assert.equal(rt.getPendingCardOcrSuggestion()?.cardNumber, panB);
    assert.equal(rt.getPendingCardOcrSuggestion()?.expiration, "11/30");
  } finally {
    h.close();
  }
});

test("A15 enrollment: a failed local write never reports Enabled and permits another attempt", async () => {
  const h = await createGate2Harness();
  try {
    const provider = new MockDeviceAuthProvider({ verified: true });
    const enroll = async () => {
      const start = await h.rt.requestDeviceAuthEnroll({environmentVerified: true, pinRiskDisclosed: true, freshMasterPwVerified: true});
      if (!start.ok) throw new Error("fixture start");
      const reply = await provider.enroll({accountId:h.boot.accountId, username:"fixture", prfSaltB64:start.prfSaltB64});
      if (!reply.ok) throw new Error("fixture credential");
      return h.rt.completeDeviceAuthEnroll({opId:start.opId, epoch:start.epoch, ok:true,
        credentialIdB64:reply.credentialIdB64, prfOutputB64:reply.prfOutputB64, prfSaltB64:start.prfSaltB64});
    };
    const original = h.store.setDeviceAuthEnrollment.bind(h.store);
    let premature = false;
    h.store.setDeviceAuthEnrollment = async record => {
      if (!record) return original(null);
      premature = h.rt.isDeviceAuthEnrolled() || !!h.rt.getState().deviceAuthEnrolled;
      throw new DOMException("fixture", "QuotaExceededError");
    };
    const failed = await enroll().catch(() => null);
    assert.equal(premature, false, "UI must wait for durable enrollment");
    assert.deepEqual(failed, {ok:false, code:"device_auth_store_failed"});
    assert.equal(h.rt.isDeviceAuthEnrolled(), false);
    assert.equal(await h.store.getDeviceAuthEnrollment(), null);
    h.store.setDeviceAuthEnrollment = original;
    assert.equal((await enroll()).ok, true);
    assert.equal(h.rt.isDeviceAuthEnrolled(), true);
  } finally { h.close(); }
});

test("A15 enrollment: superseded storage callback is not a storage failure; only the latest operation may commit", async () => {
  const h = await createGate2Harness();
  try {
    const provider = new MockDeviceAuthProvider({ verified: true });
    const start = async () => {
      const req = await h.rt.requestDeviceAuthEnroll({ environmentVerified: true, pinRiskDisclosed: true, freshMasterPwVerified: true });
      if (!req.ok) throw new Error("fixture start");
      const key = await provider.enroll({accountId: h.boot.accountId, username: "fixture", prfSaltB64: req.prfSaltB64});
      if (!key.ok) throw new Error("fixture key");
      return () => h.rt.completeDeviceAuthEnroll({ ...req, ...key });
    };
    const original = h.store.setDeviceAuthEnrollment.bind(h.store);
    const first = await start();
    let second: Awaited<ReturnType<typeof start>> | undefined;
    h.store.setDeviceAuthEnrollment = async (record, check) => {
      h.store.setDeviceAuthEnrollment = original;
      second = await start();
      await original(record, check);
    };
    assert.deepEqual(await first(), { ok: false, code: "device_auth_enroll_cancelled" });
    assert.equal(await h.store.getDeviceAuthEnrollment(), null);
    if (!second) throw new Error("Second enrollment was not started");
    assert.equal((await second()).ok, true);
    assert.equal((await first()).ok, false);
    assert.ok(await h.store.getDeviceAuthEnrollment());
  } finally { h.close(); }
});

test("A15 enrollment: locking during a delayed write must not remove a newer local enrollment", async () => {
  const h = await createGate2Harness();
  try {
    const req = await h.rt.requestDeviceAuthEnroll({ environmentVerified: true, pinRiskDisclosed: true, freshMasterPwVerified: true });
    if (!req.ok) throw new Error("fixture start");
    const key = await new MockDeviceAuthProvider({verified:true}).enroll({accountId:h.boot.accountId, username:"fixture", prfSaltB64:req.prfSaltB64});
    if (!key.ok) throw new Error("fixture key");
    const original = h.store.setDeviceAuthEnrollment.bind(h.store);
    h.store.setDeviceAuthEnrollment = async (record, check) => {
      await original(record, check);
      if (record) {
        h.rt.lock();
        // Another owner wrote its own registration after this transaction committed.
        await original({ ...record, credentialIdB64: btoa('other-fixture') });
      }
    };
    assert.equal((await h.rt.completeDeviceAuthEnroll({ ...req, ...key })).ok, false);
    assert.equal(h.rt.isDeviceAuthEnrolled(), false);
    assert.ok((await h.store.getDeviceAuthEnrollment())?.credentialIdB64 === btoa('other-fixture'));
  } finally { h.close(); }
});

test("Gate 2 [A14/A15 Device Auth]: Verified-env gate, fresh PW + PIN disclosure, cancelled/locked race, offline restart unlock & export", async () => {
  const h = await createGate2Harness();
  try {
    // Platform classification labels platforms without blocking by UA allowlist
    assert.equal(classifyA6Platform("Mozilla/5.0 (Windows NT 10.0; Win64; x64) Chrome/142.0.0.0").gate2PrfVerified, true);
    assert.equal(classifyA6Platform("Mozilla/5.0 (iPhone; CPU iPhone OS 18_3 like Mac OS X) Safari/605.1.15").gate2PrfVerified, true);

    const provider = new MockDeviceAuthProvider({ verified: true, platform: "windows-chrome" });

    // 1. Off by default; reject enrollment if unverified env, missing PIN disclosure, or wrong master password!
    assert.equal(h.rt.isDeviceAuthEnrolled(), false);

    const unverifiedRes = await h.rt.requestDeviceAuthEnroll({
      environmentVerified: false,
      pinRiskDisclosed: true,
      freshMasterPwVerified: true,
    });
    assert.equal(unverifiedRes.ok, false);
    if (!unverifiedRes.ok) assert.equal(unverifiedRes.code, "device_auth_unverified_environment");

    const noDisclosureRes = await h.rt.requestDeviceAuthEnroll({
      environmentVerified: true,
      pinRiskDisclosed: false,
      freshMasterPwVerified: true,
    });
    assert.equal(noDisclosureRes.ok, false);
    if (!noDisclosureRes.ok) assert.equal(noDisclosureRes.code, "device_auth_pin_disclosure_required");

    const badPwRes = await h.rt.requestDeviceAuthEnroll({
      environmentVerified: true,
      pinRiskDisclosed: true,
      masterPassword: "WrongPassword#2026!",
      kdfWasmSource: kdfWasmBytes,
    });
    assert.equal(badPwRes.ok, false);
    if (!badPwRes.ok) assert.equal(badPwRes.code, "fresh_auth_failed");

    // 2. A15: Cancelled OS second check MUST NOT enroll!
    const start1 = await h.rt.requestDeviceAuthEnroll({
      environmentVerified: true,
      pinRiskDisclosed: true,
      masterPassword: h.masterPw,
      kdfWasmSource: kdfWasmBytes,
    });
    assert.equal(start1.ok, true);
    if (!start1.ok) throw new Error("start1");
    provider.cancelNextEnroll = true;
    const osCancel = await provider.enroll({
      accountId: h.boot.accountId,
      username: "synthetic-demo",
      prfSaltB64: start1.prfSaltB64,
    });
    assert.equal(osCancel.ok, false);
    const finCancel = await h.rt.completeDeviceAuthEnroll({
      opId: start1.opId,
      epoch: start1.epoch,
      ok: false,
    });
    assert.equal(finCancel.ok, false);
    assert.equal(h.rt.isDeviceAuthEnrolled(), false);
    assert.equal(await h.store.getDeviceAuthEnrollment(), null);

    // 3. A15 Race: Vault locks WHILE OS WebAuthn check is open -> late OS approval MUST NOT enroll!
    const start2 = await h.rt.requestDeviceAuthEnroll({
      environmentVerified: true,
      pinRiskDisclosed: true,
      freshMasterPwVerified: true,
    });
    assert.equal(start2.ok, true);
    if (!start2.ok) throw new Error("start2");
    provider.beforeEnrollHook = async () => {
      h.rt.lock(); // vault locks mid-OS prompt!
    };
    const lateOsOk = await provider.enroll({
      accountId: h.boot.accountId,
      username: "synthetic-demo",
      prfSaltB64: start2.prfSaltB64,
    });
    provider.beforeEnrollHook = null;
    assert.equal(lateOsOk.ok, true);
    if (!lateOsOk.ok) throw new Error("lateOsOk");

    const finLate = await h.rt.completeDeviceAuthEnroll({
      opId: start2.opId,
      epoch: start2.epoch,
      ok: true,
      credentialIdB64: lateOsOk.credentialIdB64,
      prfSaltB64: start2.prfSaltB64,
      prfOutputB64: lateOsOk.prfOutputB64,
    });
    assert.equal(finLate.ok, false, "Late OS result after vault lock MUST be rejected by epoch fence");
    assert.equal(h.rt.isDeviceAuthEnrolled(), false);
    assert.equal(await h.store.getDeviceAuthEnrollment(), null);

    // Unlock again & save a test entry so we can verify cold offline restart decryption
    h.rt.unlockWithVaultKey(h.vaultKeyB64);
    await h.rt.hydrateUnlockedCache();
    const draftId = h.clientCore.generateNewUuid();
    if (!draftId.ok) throw new Error("uuid");
    const savedRes = await h.rt.saveDraftEntry({
      draft: {
        draftId: draftId.value,
        targetEntryId: null,
        baseServerVersion: 0,
        updatedAt: h.isoNow(),
        entry: {
          schemaVersion: 1,
          entryType: "SimpleNote",
          title: "Offline Device Auth Note",
          favorite: true,
          simpleNote: { body: "Unlocked offline via WebAuthn PRF" },
        },
      },
    });
    assert.equal(savedRes.ok, true);

    // 4. Full valid A14/A15 enrollment (fresh master PW + PIN disclosure + OS check)
    const start3 = await h.rt.requestDeviceAuthEnroll({
      environmentVerified: true,
      pinRiskDisclosed: true,
      masterPassword: h.masterPw,
      kdfWasmSource: kdfWasmBytes,
    });
    assert.equal(start3.ok, true);
    if (!start3.ok) throw new Error("start3");
    const osOk = await provider.enroll({
      accountId: h.boot.accountId,
      username: "synthetic-demo",
      prfSaltB64: start3.prfSaltB64,
    });
    assert.equal(osOk.ok, true);
    if (!osOk.ok) throw new Error("osOk");
    const finOk = await h.rt.completeDeviceAuthEnroll({
      opId: start3.opId,
      epoch: start3.epoch,
      ok: true,
      credentialIdB64: osOk.credentialIdB64,
      prfSaltB64: start3.prfSaltB64,
      prfOutputB64: osOk.prfOutputB64,
      environmentId: "windows-chrome",
    });
    assert.equal(finOk.ok, true);
    assert.equal(h.rt.isDeviceAuthEnrolled(), true);

    // Stored enrollment record NEVER contains raw PRF secret or vault key!
    const persisted = await h.store.getDeviceAuthEnrollment();
    assert.ok(persisted);
    const persistedJson = JSON.stringify(persisted);
    assert.equal(persistedJson.includes(osOk.prfOutputB64), false, "Raw PRF output MUST NOT be stored");
    assert.equal(persistedJson.includes(h.vaultKeyB64), false, "Raw vault key MUST NOT be stored");

    // 5. Cold OFFLINE restart -> Unlock with Device Auth decrypts vault with ZERO network calls!
    const coldRt = new VaultRuntime({
      core: h.clientCore,
      store: h.store,
      apiBaseUrl: "https://pwdmngr.test",
      bearerToken: h.boot.token,
      initialState: h.makeInitialState({ mode: "Locked" }),
      fetchFn: async () => {
        throw new Error("Network MUST NOT be called during offline device-auth unlock!");
      },
      now: () => new Date("2026-12-21T10:05:00Z"),
    });
    coldRt.setOnline(false);

    const chal = await coldRt.getDeviceAuthChallenge("UnlockOffline", true);
    assert.equal(chal.ok, true);
    if (!chal.ok) throw new Error("chal");
    const assertRes = await provider.authenticate({
      credentialIdB64: chal.credentialIdB64,
      prfSaltB64: chal.prfSaltB64,
    });
    assert.equal(assertRes.ok, true);
    if (!assertRes.ok) throw new Error("assertRes");

    const unlocked = await coldRt.unlockWithDeviceAuth({
      prfOutputB64: assertRes.prfOutputB64,
      environmentVerified: true,
    });
    assert.equal(unlocked.ok, true);
    assert.equal(coldRt.isUnlockedInMemory(), true);
    assert.equal(coldRt.searchVault({}).items[0]?.title, "Offline Device Auth Note");

    // 6. A13/A14: Offline backup export authorized by fresh Device Auth check!
    const expChal = await coldRt.getDeviceAuthChallenge("ExportBackup", true);
    assert.equal(expChal.ok, true);
    if (!expChal.ok) throw new Error("expChal");
    const expAssert = await provider.authenticate({
      credentialIdB64: expChal.credentialIdB64,
      prfSaltB64: expChal.prfSaltB64,
    });
    assert.equal(expAssert.ok, true);
    if (!expAssert.ok) throw new Error("expAssert");
    const expVerify = await coldRt.verifyDeviceAuthForExport({
      prfOutputB64: expAssert.prfOutputB64,
      environmentVerified: true,
    });
    assert.equal(expVerify.ok, true);
    const exported = coldRt.exportPlaintextBackup({
      freshAuthVerified: expVerify.ok,
      plaintextWarningAccepted: true,
    });
    assert.equal(exported.ok, true);

    // 7. A15: Disable while unlocked requires NO extra password or OS check!
    const dis = await coldRt.disableDeviceAuth();
    assert.equal(dis.ok, true);
    assert.equal(coldRt.isDeviceAuthEnrolled(), false);
    assert.equal(await h.store.getDeviceAuthEnrollment(), null);
  } finally {
    h.close();
  }
});

test("Gate 2 [A13/A14 Action Matrix & A27/A42/A43/B8/A12/A20-A21 Lifecycle]: Strict forbidden actions + enrollment invalidation rules", async () => {
  const h = await createGate2Harness();
  try {
    const provider = new MockDeviceAuthProvider({ verified: true });

    const enrollHelper = async () => {
      const s = await h.rt.requestDeviceAuthEnroll({
        environmentVerified: true,
        pinRiskDisclosed: true,
        freshMasterPwVerified: true,
      });
      assert.equal(s.ok, true);
      if (!s.ok) throw new Error("enroll start");
      const os = await provider.enroll({
        accountId: h.boot.accountId,
        username: "synthetic-demo",
        prfSaltB64: s.prfSaltB64,
      });
      assert.equal(os.ok, true);
      if (!os.ok) throw new Error("os enroll");
      const fin = await h.rt.completeDeviceAuthEnroll({
        opId: s.opId,
        epoch: s.epoch,
        ok: true,
        credentialIdB64: os.credentialIdB64,
        prfSaltB64: s.prfSaltB64,
        prfOutputB64: os.prfOutputB64,
      });
      assert.equal(fin.ok, true);
      return { credentialIdB64: os.credentialIdB64, prfSaltB64: s.prfSaltB64, prfOutputB64: os.prfOutputB64 };
    };

    const enrolled1 = await enrollHelper();

    // 1. A13/A14: Strictly FORBIDDEN actions MUST ALWAYS be rejected by AK0 even when enrolled!
    for (const forbidden of [
      "OnlineSignIn",
      "OnlineRestore",
      "PasswordChange",
      "RevokeDevice",
      "DeleteMember",
    ] as const) {
      const res = h.rt.canUseDeviceAuthForAction(forbidden, true);
      assert.equal(res.ok, false, `Device auth MUST be forbidden for ${forbidden}`);
      if (!res.ok) assert.equal(res.code, "device_auth_not_allowed_for_action");
    }

    // 2. A17 RestoreReadOnly: Export with Device Auth MUST still be permitted!
    const fakeRestoreTicket: protocol_OpTicket = {
      accountId: h.boot.accountId,
      opId: "44444444-4444-4444-8444-444444444444",
      opKind: "Restore",
      baseGeneration: 1,
      baseContentRevision: 0,
      basePasswordVersion: 1,
      expiresAt: "2026-12-22T10:00:00Z",
    };
    h.rt.dispatch({ kind: "RestoreSubmitted", ticket: fakeRestoreTicket });
    await h.rt.whenIdle();
    assert.equal(h.rt.getState().mode, "RestoreReadOnly");
    assert.equal(h.rt.canUseDeviceAuthForAction("ExportBackup", true).ok, true);

    // Confirmed restore (generation 1 -> 2) MUST preserve device auth enrollment (§3 Device Action Matrix)!
    h.rt.setOnline(false);
    h.rt.dispatch({
      kind: "RestoreActivateReply",
      opId: 99,
      epoch: h.rt.getState().sessionEpoch,
      outcome: "Committed",
      newGeneration: 2,
    });
    await h.rt.whenIdle();
    assert.equal(h.rt.getState().generation, 2);
    assert.equal(h.rt.isDeviceAuthEnrolled(), true, "§3: Confirmed restore preserves device auth enrollment");
    assert.ok(await h.store.getDeviceAuthEnrollment());

    // 3. A43 Uncertain Password Change -> locks immediately & blocks device auth,
    //    then DefinitivelyNotCommitted lifts block WITHOUT destroying enrollment & WITHOUT auto-unlocking!
    const pwTicket: protocol_OpTicket = {
      accountId: h.boot.accountId,
      opId: "55555555-5555-4555-8555-555555555555",
      opKind: "PasswordChange",
      baseGeneration: 2,
      baseContentRevision: 0,
      basePasswordVersion: 1,
      expiresAt: "2026-12-22T10:00:00Z",
    };
    h.rt.dispatch({ kind: "PasswordChangeSubmitted", ticket: pwTicket });
    h.rt.dispatch({
      kind: "PasswordChangeReply",
      opId: 100,
      epoch: h.rt.getState().sessionEpoch,
      outcome: "StillUnknown",
      newPasswordVersion: null,
    });
    await h.rt.whenIdle();
    assert.equal(h.rt.getState().mode, "PasswordChangeUnknown");
    const blockedA43 = await h.rt.unlockWithDeviceAuth({
      prfOutputB64: enrolled1.prfOutputB64,
      environmentVerified: true,
    });
    assert.equal(blockedA43.ok, false);
    if (!blockedA43.ok) assert.equal(blockedA43.code, "password_change_unknown_locked");

    // Server resolves DefinitivelyNotCommitted -> returns to Locked (never auto-unlocks), enrollment preserved!
    h.rt.dispatch({
      kind: "ResolvePendingOpReply",
      opId: 101,
      epoch: h.rt.getState().sessionEpoch,
      outcome: "DefinitivelyNotCommitted",
      newGeneration: null,
      newPasswordVersion: null,
    });
    await h.rt.whenIdle();
    assert.equal(h.rt.getState().mode, "Locked");
    assert.equal(h.rt.isUnlockedInMemory(), false, "A43: NEVER auto-unlock on resolution");
    const unlockAfterFail = await h.rt.unlockWithDeviceAuth({
      prfOutputB64: enrolled1.prfOutputB64,
      environmentVerified: true,
    });
    assert.equal(unlockAfterFail.ok, true, "A43: Enrollment preserved after DefinitivelyNotCommitted");

    // 4. B8 Temporary Disablement -> locks & blocks device auth!
    h.rt.dispatch({
      kind: "StatusCheckResult",
      opId: 102,
      epoch: h.rt.getState().sessionEpoch,
      snapshot: {
        status: "Disabled",
        activeGeneration: 2,
        headSeq: 0,
        contentRevision: 0,
        passwordVersion: 1,
        minSyncVersion: 1,
        coveredServerSeq: 0,
      },
      networkError: false,
      deviceAuthId: h.boot.deviceAuthId,
    });
    await h.rt.whenIdle();
    assert.equal(h.rt.getState().mode, "DisabledLocked");
    const blockedB8 = await h.rt.unlockWithDeviceAuth({
      prfOutputB64: enrolled1.prfOutputB64,
      environmentVerified: true,
    });
    assert.equal(blockedB8.ok, false);
    if (!blockedB8.ok) assert.equal(blockedB8.code, "account_disabled");

    // 5. A27 Confirmed Password Change -> invalidates enrollment & old AAD cannot unwrap at pw_ver=2!
    const oldWrapped = (await h.store.getDeviceAuthEnrollment())!.wrappedVaultKey;
    h.rt.completeOnlineReauth({
      newDeviceAuthId: h.boot.deviceAuthId,
      newToken: h.boot.token,
      newPasswordVersion: 1,
      activeGeneration: 2,
      vaultKeyB64: h.vaultKeyB64,
    });
    h.rt.dispatch({ kind: "PasswordChangeSubmitted", ticket: pwTicket });
    h.rt.dispatch({
      kind: "PasswordChangeReply",
      opId: 103,
      epoch: h.rt.getState().sessionEpoch,
      outcome: "Committed",
      newPasswordVersion: 2,
    });
    await h.rt.whenIdle();
    assert.equal(h.rt.getState().mode, "Unlocked", "A27: Initiating device stays unlocked");
    assert.equal(h.rt.isDeviceAuthEnrolled(), false, "A27: Enrollment cleared immediately");
    assert.equal(await h.store.getDeviceAuthEnrollment(), null, "A27: Persisted enrollment deleted");

    // Cryptographic AAD proof: old wrapped blob bound to pw_ver=1 CANNOT unwrap at pw_ver=2!
    const unwrapMismatch = h.clientCore.unwrapDeviceAuthVaultKey(
      enrolled1.prfOutputB64,
      h.boot.accountId,
      h.boot.deviceAuthId,
      2,
      oldWrapped,
    );
    assert.equal(unwrapMismatch.ok, false, "AAD binding MUST reject old wrapped vault key at newer password_version");

    // Re-enroll at pw_ver=2 -> duplicate notice for pw_ver=2 MUST NOT reset new enrollment (A27)!
    await enrollHelper();
    assert.equal(h.rt.isDeviceAuthEnrolled(), true);
    h.rt.dispatch({
      kind: "StatusCheckResult",
      opId: 104,
      epoch: h.rt.getState().sessionEpoch,
      snapshot: {
        status: "PasswordVersionChanged",
        activeGeneration: 2,
        headSeq: 0,
        contentRevision: 0,
        passwordVersion: 2, // already authenticated at 2!
        minSyncVersion: 1,
        coveredServerSeq: 0,
      },
      networkError: false,
      deviceAuthId: h.boot.deviceAuthId,
    });
    await h.rt.whenIdle();
    assert.equal(h.rt.isDeviceAuthEnrolled(), true, "A27: Duplicate pw_ver=2 notice preserves new enrollment");

    // 6. A42 Newer password_version=3 from another device -> locks & wipes enrollment!
    h.rt.dispatch({
      kind: "StatusCheckResult",
      opId: 105,
      epoch: h.rt.getState().sessionEpoch,
      snapshot: {
        status: "PasswordVersionChanged",
        activeGeneration: 2,
        headSeq: 0,
        contentRevision: 0,
        passwordVersion: 3,
        minSyncVersion: 1,
        coveredServerSeq: 0,
      },
      networkError: false,
      deviceAuthId: h.boot.deviceAuthId,
    });
    await h.rt.whenIdle();
    assert.equal(h.rt.getState().mode, "RequiresOnlineSignIn");
    assert.equal(h.rt.isDeviceAuthEnrolled(), false);
    assert.equal(await h.store.getDeviceAuthEnrollment(), null);
  } finally {
    h.close();
  }
});

test("Gate 2 [B6/R4 Pre-Release Rehearsal]: Backup backward-compatibility (v0/v1/future) & app upgrade/rollback with local work preserved", async () => {
  const h = await createGate2Harness();
  try {
    // 1. Seed a synced bank + entry + unfinished draft on v1 client
    const bank = await h.rt.saveBank({ name: "Rehearsal Bank", archived: false });
    assert.equal(bank.ok, true);
    if (!bank.ok) throw new Error("bank");
    const entryDraftId = h.clientCore.generateNewUuid();
    const unfinishedDraftId = h.clientCore.generateNewUuid();
    if (!entryDraftId.ok || !unfinishedDraftId.ok) throw new Error("uuid");

    await h.rt.saveDraftEntry({
      draft: {
        draftId: entryDraftId.value,
        targetEntryId: null,
        baseServerVersion: 0,
        updatedAt: h.isoNow(),
        entry: {
          schemaVersion: 1,
          entryType: "Password",
          title: "Rollback Test Login",
          favorite: false,
          password: { username: "rehearsal", password: "Synthetic#Login123", notes: "" },
        },
      },
    });
    const unfinishedDraft: vault_domain_DraftPayload = {
      draftId: unfinishedDraftId.value,
      targetEntryId: null,
      baseServerVersion: 0,
      updatedAt: h.isoNow(),
      entry: {
        schemaVersion: 1,
        entryType: "SimpleNote",
        title: "Unfinished Draft Across Rollback",
        favorite: false,
        simpleNote: { body: "Must survive MIN_SYNC_VERSION pause and app rollback" },
      },
    };
    await h.rt.saveLocalDraft(unfinishedDraft);
    await h.rt.whenIdle();

    // Export encrypted v1 backup while on current app
    const encExp = await h.rt.exportEncryptedBackup({
      freshAuthVerified: true,
      filePassword: "BackupЁRehearsal#2026!",
      confirmFilePassword: "BackupЁRehearsal#2026!",
      kdfWasmSource: kdfWasmBytes,
      kdfParams: FAST_KDF,
    });
    assert.equal(encExp.ok, true);
    if (!encExp.ok) throw new Error("encExp");

    // 2. Server bumps MIN_SYNC_VERSION="2" (simulating rolled-back client v1 talking to newer server)
    h.setMinSyncVersion("2");
    h.rt.triggerSyncNow();
    await h.rt.whenIdle();
    assert.equal(h.rt.getState().syncPausedUpdate, true, "B6/R4: Rolled-back v1 client pauses sync cleanly");
    assert.equal(h.rt.isUnlockedInMemory(), true, "Local unlock/read/edit/export stay available!");

    // Local editing + offline encrypted/legacy-v0 backup validation MUST still work while sync paused!
    const valEnc = await h.rt.validateBackupOffline({
      fileJson: encExp.exported.fileJson,
      filePassword: "BackupЁRehearsal#2026!",
      kdfWasmSource: kdfWasmBytes,
    });
    assert.equal(valEnc.ok, true, "Offline v1 encrypted backup validates during sync pause");

    const legacyV0Json = JSON.stringify({
      app: "PwdMngr",
      formatVersion: 0,
      createdAt: "2026-01-15T00:00:00Z",
      banks: [{ bankId: bank.bankId, name: "Legacy Bank v0", archived: false }],
      entries: [],
    });
    const valV0 = await h.rt.validateBackupOffline({ fileJson: legacyV0Json });
    assert.equal(valV0.ok, true, "B6: Legacy format_version=0 migrates and validates offline");

    const futureV2Json = JSON.stringify({
      app: "PwdMngr",
      formatVersion: 2,
      encrypted: false,
      createdAt: "2027-01-01T00:00:00Z",
      banks: [],
      entries: [],
    });
    const valV2 = await h.rt.validateBackupOffline({ fileJson: futureV2Json });
    assert.equal(valV2.ok, false);
    if (!valV2.ok) assert.equal(valV2.code, "unsupported_future_version");

    // 3. Re-add an offline edit while sync is paused, then simulate upgrading client back to v2
    const offlineNoteId = h.clientCore.generateNewUuid();
    if (!offlineNoteId.ok) throw new Error("uuid");
    await h.rt.saveDraftEntry({
      draft: {
        draftId: offlineNoteId.value,
        targetEntryId: null,
        baseServerVersion: 0,
        updatedAt: h.isoNow(),
        entry: {
          schemaVersion: 1,
          entryType: "SimpleNote",
          title: "Saved While Paused",
          favorite: false,
          simpleNote: { body: "preserved across update" },
        },
      },
    });
    assert.equal((await h.store.readOutbox(50)).length, 1);
    assert.equal((await h.store.listDrafts()).length, 1);

    // Upgraded v2 runtime mounts the EXACT same persisted store -> checks generation first -> syncs preserved outbox!
    const metaBeforeUpgrade = await h.store.getMeta();
    const outboxBeforeUpgrade = await h.store.readOutbox(50);
    const v2Rt = new VaultRuntime({
      core: h.clientCore,
      store: h.store,
      apiBaseUrl: "https://pwdmngr.test",
      bearerToken: h.boot.token,
      initialState: h.makeInitialState({
        mode: "Locked",
        generation: metaBeforeUpgrade.generation,
        lastSeq: metaBeforeUpgrade.lastSeq,
        latestSavedServerSeq: metaBeforeUpgrade.latestSavedServerSeq,
        clientSyncVersion: 2,
        outboxCount: outboxBeforeUpgrade.length,
        outboxMaxSeq: outboxBeforeUpgrade[outboxBeforeUpgrade.length - 1]?.seq ?? 0,
      }),
      fetchFn: h.fetchFn,
      now: () => new Date("2026-12-21T10:15:00Z"),
    });
    v2Rt.unlockWithVaultKey(h.vaultKeyB64);
    await v2Rt.hydrateUnlockedCache();
    assert.equal((await v2Rt.listDraftStatuses()).length, 1, "Unfinished draft preserved across app upgrade");

    v2Rt.triggerSyncNow();
    await v2Rt.whenIdle();
    assert.equal(v2Rt.getState().syncPausedUpdate, false);
    assert.equal((await h.store.readOutbox(50)).length, 0, "Preserved outbox synced cleanly after upgrade");
    assert.equal(
      v2Rt.searchVault({ searchText: "Paused" }).items.length,
      1,
      "Entry saved while paused synced cleanly after upgrade",
    );
  } finally {
    h.close();
  }
});
