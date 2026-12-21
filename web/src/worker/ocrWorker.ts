/// <reference lib="webworker" />
import { recognizeCardImageSync } from "../adapters/cardOcr.ts";

/**
 * Short-lived disposable Web Worker for offline Latin+Cyrillic payment-card OCR.
 * Receives transferred RGBA pixels, runs local recognition with zero network I/O,
 * zeroizes the pixel buffer in `finally`, and posts back only raw text lines + timing metrics.
 */

interface OcrWorkerRequest {
  readonly width: number;
  readonly height: number;
  readonly rgbaBuffer: ArrayBuffer;
  readonly sideHint?: "front" | "back";
}

self.onmessage = (event: MessageEvent<OcrWorkerRequest>) => {
  const { width, height, rgbaBuffer, sideHint } = event.data;
  const rgba = new Uint8ClampedArray(rgbaBuffer);
  try {
    const result = recognizeCardImageSync({ width, height, rgba }, { sideHint });
    self.postMessage({ ok: true, result });
  } catch (err) {
    self.postMessage({
      ok: false,
      error: err instanceof Error ? err.message : String(err),
    });
  } finally {
    rgba.fill(0);
  }
};
