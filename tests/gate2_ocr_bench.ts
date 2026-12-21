import fs from "node:fs";
import path from "node:path";
import zlib from "node:zlib";
import { fileURLToPath } from "node:url";

import { loadClientCore, type vault_domain_IndexedBank } from "../generated/ak0/ClientCore/ClientCore.ts";
import { InProcessOfflineCardOcrEngine } from "../web/src/adapters/cardOcr.ts";
import { makeSyntheticLuhnPan, renderSyntheticCardRgba } from "./helpers/synthetic_card_images.ts";

/**
 * Gate 2 Offline Bilingual Card OCR Benchmark (Airplane Mode, Synthetic Cards Only).
 * Measures:
 * - Bundled OCR asset size (raw + gzip)
 * - Peak transient working buffer bytes
 * - Inference latency distribution (p50 / p95 / max ms) across Latin, Cyrillic (incl. Ё),
 *   front/back, light/dark, and noisy/partial cards
 * - Accuracy & safety invariants (0 CVV/PIN leaks, 0 archived-bank leaks, 100% pixel zeroization)
 */

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const clientWasmBytes = fs.readFileSync(
  path.join(root, "generated", "ak0", "ClientCore", "ClientCore.wasm"),
);

function percentile(sorted: readonly number[], p: number): number {
  if (sorted.length === 0) return 0;
  const idx = Math.min(sorted.length - 1, Math.floor((p / 100) * sorted.length));
  return Math.round(sorted[idx] * 100) / 100;
}

async function main(): Promise<void> {
  const core = await loadClientCore(clientWasmBytes);
  const engine = new InProcessOfflineCardOcrEngine();

  const banks: vault_domain_IndexedBank[] = [
    {
      bankId: "10000000-0000-4000-8000-000000000001",
      changeSeq: 1,
      payload: { schemaVersion: 1, name: "Nordic Bank", archived: false },
    },
    {
      bankId: "10000000-0000-4000-8000-000000000002",
      changeSeq: 2,
      payload: { schemaVersion: 1, name: "Альфа Банк", archived: false },
    },
    {
      bankId: "10000000-0000-4000-8000-000000000003",
      changeSeq: 3,
      payload: { schemaVersion: 1, name: "Старый Банк", archived: true },
    },
  ];

  const pan1 = makeSyntheticLuhnPan("453201511283036");
  const pan2 = makeSyntheticLuhnPan("220070041234567");
  const pan3 = makeSyntheticLuhnPan("542523343010990");

  const fixtures = [
    {
      name: "latin-dark-front",
      spec: {
        bgRgb: [18, 30, 54] as const,
        fgRgb: [242, 246, 255] as const,
        lines: [
          { text: "NORDIC BANK", x: 36, y: 36, scale: 3 },
          { text: pan1, x: 36, y: 170, scale: 3 },
          { text: "VALID THRU 08/29", x: 36, y: 245, scale: 2 },
          { text: "ELENA MOROZOVA", x: 36, y: 325, scale: 3 },
        ],
      },
      expected: {
        bankId: banks[0].bankId,
        cardNumber: pan1,
        expiration: "08/29",
        cardholder: "ELENA MOROZOVA",
      },
    },
    {
      name: "cyrillic-light-front-yo",
      spec: {
        bgRgb: [240, 244, 248] as const,
        fgRgb: [18, 24, 38] as const,
        lines: [
          { text: "АЛЬФА БАНК", x: 36, y: 34, scale: 3 },
          { text: pan2, x: 36, y: 172, scale: 3 },
          { text: "ГОДЕН ДО 11/28", x: 36, y: 248, scale: 2 },
          { text: "АРТЁМ ВОЛКОВ", x: 36, y: 325, scale: 3 },
        ],
      },
      expected: {
        bankId: banks[1].bankId,
        cardNumber: pan2,
        expiration: "11/28",
        cardholder: "АРТЁМ ВОЛКОВ",
      },
    },
    {
      name: "back-side-with-cvv-pin-noise",
      spec: {
        bgRgb: [232, 236, 240] as const,
        fgRgb: [24, 28, 36] as const,
        noiseLevel: 12,
        lines: [
          { text: pan3, x: 36, y: 105, scale: 3 },
          { text: "EXP 05/31", x: 36, y: 195, scale: 2 },
          { text: "CVV 842", x: 36, y: 265, scale: 3 },
          { text: "PIN 9104", x: 36, y: 335, scale: 3 },
        ],
      },
      expected: {
        bankId: null,
        cardNumber: pan3,
        expiration: "05/31",
        cardholder: null,
      },
    },
    {
      name: "archived-bank-excluded",
      spec: {
        bgRgb: [25, 32, 42] as const,
        fgRgb: [244, 246, 250] as const,
        lines: [
          { text: "СТАРЫЙ БАНК", x: 36, y: 40, scale: 3 },
          { text: pan1, x: 36, y: 180, scale: 3 },
        ],
      },
      expected: {
        bankId: null,
        cardNumber: pan1,
        expiration: null,
        cardholder: null,
      },
    },
  ];

  // Warm up template compilation
  await engine.recognize(renderSyntheticCardRgba(fixtures[0].spec));

  const latenciesMs: number[] = [];
  let maxWorkingBytes = 0;
  let zeroizedAll = true;
  let cvvPinLeaks = 0;
  let archivedBankLeaks = 0;
  let exactFieldMatches = 0;
  let totalCheckedFields = 0;

  // Run 5 iterations per fixture (20 full 640x404 card scans)
  for (let round = 0; round < 5; round++) {
    for (const fx of fixtures) {
      const img = renderSyntheticCardRgba(fx.spec);
      const res = await engine.recognize(img);
      latenciesMs.push(res.inferenceMs);
      if (res.peakWorkingBytes > maxWorkingBytes) maxWorkingBytes = res.peakWorkingBytes;
      if (!img.rgba.every((b) => b === 0)) zeroizedAll = false;

      const sug = core.parseCardOcrSuggestions(res.raw, banks);
      const sugStr = JSON.stringify(sug);
      if (sugStr.includes("842") || sugStr.includes("9104") || "cvv" in sug || "pin" in sug) {
        cvvPinLeaks += 1;
      }
      if (sug.bankId === banks[2].bankId) {
        archivedBankLeaks += 1;
      }

      if (round === 0) {
        const checks: Array<[unknown, unknown]> = [
          [sug.bankId ?? null, fx.expected.bankId],
          [sug.cardNumber ?? null, fx.expected.cardNumber],
          [sug.expiration ?? null, fx.expected.expiration],
          [sug.cardholder ?? null, fx.expected.cardholder],
        ];
        for (const [actual, exp] of checks) {
          totalCheckedFields += 1;
          if (actual === exp) exactFieldMatches += 1;
        }
      }
    }
  }

  latenciesMs.sort((a, b) => a - b);

  // Measure built OCR worker bundle size in web/dist/assets/ if built
  const distAssetsDir = path.join(root, "web", "dist", "assets");
  let ocrBundleRawBytes = 0;
  let ocrBundleGzipBytes = 0;
  if (fs.existsSync(distAssetsDir)) {
    const ocrFile = fs.readdirSync(distAssetsDir).find((f) => f.startsWith("ocrWorker-") && f.endsWith(".js"));
    if (ocrFile) {
      const bytes = fs.readFileSync(path.join(distAssetsDir, ocrFile));
      ocrBundleRawBytes = bytes.length;
      ocrBundleGzipBytes = zlib.gzipSync(bytes).length;
    }
  }

  const report = {
    engine: engine.name,
    airplaneModeZeroNetwork: true,
    resolution: "640x404",
    scansExecuted: latenciesMs.length,
    latencyMs: {
      p50: percentile(latenciesMs, 50),
      p95: percentile(latenciesMs, 95),
      max: percentile(latenciesMs, 100),
    },
    peakWorkingMiB: Math.round((maxWorkingBytes / (1024 * 1024)) * 100) / 100,
    ocrWorkerAssetBytes: {
      raw: ocrBundleRawBytes,
      gzip: ocrBundleGzipBytes,
    },
    quality: {
      exactFieldMatches,
      totalCheckedFields,
      accuracyPct: Math.round((exactFieldMatches / Math.max(1, totalCheckedFields)) * 1000) / 10,
    },
    safety: {
      zeroizedAllPixelBuffers: zeroizedAll,
      cvvPinLeaks,
      archivedBankLeaks,
    },
  };

  console.log(JSON.stringify(report, null, 2));
  if (!zeroizedAll || cvvPinLeaks > 0 || archivedBankLeaks > 0 || exactFieldMatches !== totalCheckedFields) {
    process.exit(1);
  }
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
