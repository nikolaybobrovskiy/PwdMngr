/// <reference lib="webworker" />
import * as ort from "onnxruntime-web/wasm";
import { buildPpOcrVocab, runPpOcrOnRgba, type OrtSessionLike } from "../adapters/ppocrEngine.ts";

declare const __PWDMNGR_OCR_BASE__: string;

/**
 * Short-lived disposable Web Worker running PP-OCR (PP-OCRv3_mobile_det + eslav_PP-OCRv5_mobile_rec)
 * directly inside this worker via `onnxruntime-web/wasm` (single-threaded, proxy: false, NO nested worker).
 * - 100% same-origin & offline: zero CDN calls, zero external requests.
 * - Releases ONNX sessions, disposes tensors, and zeroizes owned RGBA/float buffers in `finally`.
 * - Terminating this worker immediately cancels model load or inference.
 */

interface OcrWorkerRequest {
  readonly width: number;
  readonly height: number;
  readonly rgbaBuffer: ArrayBuffer;
  readonly sideHint?: "front" | "back";
}

async function fetchModelBytes(url: string): Promise<Uint8Array> {
  const resp = await fetch(url);
  if (!resp.ok) throw new Error(`Failed to load OCR asset (${resp.status}): ${url}`);
  const ct = (resp.headers.get("content-type") || "").toLowerCase();
  if (ct.includes("text/html")) {
    throw new Error(`OCR asset returned HTML fallback: ${url}`);
  }
  return new Uint8Array(await resp.arrayBuffer());
}

self.onmessage = async (event: MessageEvent<OcrWorkerRequest>) => {
  const { width, height, rgbaBuffer, sideHint } = event.data;
  const rgba = new Uint8ClampedArray(rgbaBuffer);
  let detSession: ort.InferenceSession | null = null;
  let recSession: ort.InferenceSession | null = null;
  let detBytes: Uint8Array | null = null;
  let recBytes: Uint8Array | null = null;

  try {
    const base = (typeof __PWDMNGR_OCR_BASE__ === "string" ? __PWDMNGR_OCR_BASE__ : "/").replace(/\/?$/, "/");
    const absBase = new URL(base, self.location.origin).href;

    ort.env.wasm.numThreads = 1;
    ort.env.wasm.proxy = false;
    ort.env.wasm.wasmPaths = absBase;

    const [dBytes, rBytes, dictText] = await Promise.all([
      fetchModelBytes(`${absBase}det.onnx`),
      fetchModelBytes(`${absBase}rec.onnx`),
      fetchModelBytes(`${absBase}dict.txt`).then((b) => new TextDecoder("utf-8").decode(b)),
    ]);
    detBytes = dBytes;
    recBytes = rBytes;
    const vocab = buildPpOcrVocab(dictText);

    detSession = await ort.InferenceSession.create(detBytes, { executionProviders: ["wasm"] });
    recSession = await ort.InferenceSession.create(recBytes, { executionProviders: ["wasm"] });

    const result = await runPpOcrOnRgba({
      image: { width, height, rgba },
      detSession: detSession as unknown as OrtSessionLike,
      recSession: recSession as unknown as OrtSessionLike,
      vocab,
      makeTensor: (type, data, dims) => new ort.Tensor(type, data, dims),
      opts: { sideHint },
    });
    self.postMessage({ ok: true, result });
  } catch (err) {
    self.postMessage({
      ok: false,
      error: err instanceof Error ? err.message : String(err),
    });
  } finally {
    if (rgba.byteLength) rgba.fill(0);
    if (detBytes?.byteLength) detBytes.fill(0);
    if (recBytes?.byteLength) recBytes.fill(0);
    try {
      await detSession?.release();
    } catch {
      // Worker is terminated by DisposableWorkerCardOcrEngine immediately after reply.
    }
    try {
      await recSession?.release();
    } catch {
      // Worker is terminated by DisposableWorkerCardOcrEngine immediately after reply.
    }
  }
};
