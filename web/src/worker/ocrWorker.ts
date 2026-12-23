/// <reference lib="webworker" />
import { createWorker, OEM } from "tesseract.js";
import type { card_ocr_OcrTextLine } from "../../../generated/ak0/ClientCore/ClientCore.ts";
import type { CardOcrEngineResult } from "../adapters/cardOcr.ts";

declare const __PWDMNGR_OCR_BASE__: string;

/**
 * Short-lived disposable Web Worker wrapping Tesseract.js 7.0.0 (eng + rus, LSTM-only).
 * - 100% same-origin & offline: ZERO CDN calls, NO blob: workers, cacheMethod: "none".
 * - Terminating this parent worker kills the nested Tesseract worker immediately, including
 *   during language download/init.
 * - Zeroizes owned RGBA and BMP buffers in `finally` (copies inside WASM memory are freed
 *   when the worker is terminated, not provably zeroized).
 */

interface OcrWorkerRequest {
  readonly width: number;
  readonly height: number;
  readonly rgbaBuffer: ArrayBuffer;
  readonly sideHint?: "front" | "back";
}

/** Encode raw RGBA pixels into an uncompressed top-down 24-bit BMP (zero OffscreenCanvas dependency). */
function encodeRgbaToBmp(width: number, height: number, rgba: Uint8ClampedArray): Uint8Array {
  const rowStride = Math.ceil((width * 3) / 4) * 4;
  const pixelBytes = rowStride * height;
  const headerSize = 54;
  const out = new Uint8Array(headerSize + pixelBytes);
  const view = new DataView(out.buffer);
  // BITMAPFILEHEADER
  out[0] = 0x42; // 'B'
  out[1] = 0x4d; // 'M'
  view.setUint32(2, out.length, true);
  view.setUint32(10, headerSize, true);
  // BITMAPINFOHEADER
  view.setUint32(14, 40, true);
  view.setInt32(18, width, true);
  view.setInt32(22, -height, true); // negative = top-down rows
  view.setUint16(26, 1, true); // planes
  view.setUint16(28, 24, true); // 24-bit BGR
  view.setUint32(34, pixelBytes, true);

  for (let y = 0; y < height; y++) {
    const dstRow = headerSize + y * rowStride;
    const srcRow = y * width * 4;
    for (let x = 0; x < width; x++) {
      const si = srcRow + x * 4;
      const di = dstRow + x * 3;
      out[di] = rgba[si + 2]; // B
      out[di + 1] = rgba[si + 1]; // G
      out[di + 2] = rgba[si]; // R
    }
  }
  return out;
}

function extractPerLineResults(data: {
  blocks?: Array<{
    paragraphs?: Array<{
      lines?: Array<{ text?: string; confidence?: number }>;
    }>;
  }> | null;
  text?: string;
}): card_ocr_OcrTextLine[] {
  const out: card_ocr_OcrTextLine[] = [];
  if (Array.isArray(data.blocks)) {
    for (const block of data.blocks) {
      if (!Array.isArray(block?.paragraphs)) continue;
      for (const para of block.paragraphs) {
        if (!Array.isArray(para?.lines)) continue;
        for (const line of para.lines) {
          const text = (line?.text ?? "").trim();
          if (text.length < 2) continue;
          const conf = Number.isFinite(line?.confidence) ? Math.max(0, Math.min(100, Math.round(line!.confidence!))) : 0;
          out.push({ text, confidence: conf });
        }
      }
    }
  }
  return out;
}

self.onmessage = async (event: MessageEvent<OcrWorkerRequest>) => {
  const { width, height, rgbaBuffer, sideHint } = event.data;
  const rgba = new Uint8ClampedArray(rgbaBuffer);
  const t0 = performance.now();
  let bmp: Uint8Array | null = null;
  let tessWorker: Awaited<ReturnType<typeof createWorker>> | null = null;
  let initError: string | null = null;

  try {
    if (width < 32 || height < 20 || rgba.byteLength < width * height * 4) {
      const result: CardOcrEngineResult = {
        raw: { sideHint: sideHint ?? null, lines: [] },
        decodeMs: 0,
        inferenceMs: Math.round((performance.now() - t0) * 100) / 100,
        peakWorkingBytes: rgba.byteLength,
        engineName: "tesseract-7.0.0-eng+rus-wasm",
      };
      self.postMessage({ ok: true, result });
      return;
    }

    const origin = self.location.origin;
    const base = (typeof __PWDMNGR_OCR_BASE__ === "string" ? __PWDMNGR_OCR_BASE__ : "/").replace(/\/?$/, "/");
    const absBase = new URL(base, origin).href;

    bmp = encodeRgbaToBmp(width, height, rgba);
    if (rgba.byteLength) rgba.fill(0);

    tessWorker = await createWorker(["eng", "rus"], OEM.LSTM_ONLY, {
      workerBlobURL: false,
      cacheMethod: "none",
      gzip: true,
      workerPath: `${absBase}worker.min.js`,
      corePath: `${absBase}tesseract-core-simd-lstm.wasm.js`,
      langPath: absBase.replace(/\/$/, ""),
      errorHandler: (err: unknown) => {
        initError = err instanceof Error ? err.message : String(err);
      },
    });
    if (initError) throw new Error(initError);

    const { data } = await tessWorker.recognize(bmp, {}, { blocks: true, text: true });
    const lines = extractPerLineResults(data);

    const result: CardOcrEngineResult = {
      raw: { sideHint: sideHint ?? null, lines },
      decodeMs: 0,
      inferenceMs: Math.round((performance.now() - t0) * 100) / 100,
      peakWorkingBytes: bmp.byteLength,
      engineName: "tesseract-7.0.0-eng+rus-wasm",
    };
    self.postMessage({ ok: true, result });
  } catch (err) {
    self.postMessage({
      ok: false,
      error: err instanceof Error ? err.message : String(err),
    });
  } finally {
    if (rgba.byteLength) rgba.fill(0);
    if (bmp && bmp.byteLength) bmp.fill(0);
    if (tessWorker) {
      try {
        await tessWorker.terminate();
      } catch {
        // Parent worker is also terminated by DisposableWorkerCardOcrEngine.
      }
    }
  }
};
