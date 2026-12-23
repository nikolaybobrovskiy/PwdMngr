import type { card_ocr_OcrTextLine } from "../../../generated/ak0/ClientCore/ClientCore.ts";
import type { CardOcrEngineOptions, CardOcrEngineResult, CardOcrImageBuffer } from "./cardOcr.ts";

/**
 * Pure shared PP-OCR kernel (PP-OCRv3_mobile_det + eslav_PP-OCRv5_mobile_rec).
 * Runs identically in a disposable Web Worker (`onnxruntime-web/wasm`) and Node.js tests.
 *
 * Design & Safety Guarantees:
 * - Zero CDN / zero network inside this kernel.
 * - Detects text on a downscaled copy (maxSide <= 1280, multiples of 32), but crops
 *   recognition strips from the FULL available RGBA image.
 * - For wide horizontal candidate PAN lines, evaluates multiple DBNet unclip paddings
 *   and drops conflicting Luhn-valid candidates instead of guessing.
 * - Asserts recognizer class count matches dictionary (blank + dict lines + space).
 * - Disposes all tensors and releases caller-supplied scratch buffers in `finally`.
 */

const DET_MEAN: readonly [number, number, number] = [0.485, 0.456, 0.406];
const DET_STD: readonly [number, number, number] = [0.229, 0.224, 0.225];
const DET_MAX_SIDE = 1280;
const DET_THRESH = 0.3;
const DET_MIN_SCORE = 0.45;
const REC_HEIGHT = 48;
const REC_MAX_WIDTH = 1024;

export interface OrtTensorLike {
  readonly dims: readonly number[];
  readonly data: Float32Array | ArrayLike<number>;
  dispose?(): void;
}

export interface OrtSessionLike {
  readonly inputNames: readonly string[];
  readonly outputNames: readonly string[];
  run(feeds: Record<string, OrtTensorLike>): Promise<Record<string, OrtTensorLike>>;
  release?(): Promise<void>;
}

export type OrtTensorFactory = (type: "float32", data: Float32Array, dims: readonly number[]) => OrtTensorLike;

export interface PpOcrRunParams {
  readonly image: CardOcrImageBuffer;
  readonly detSession: OrtSessionLike;
  readonly recSession: OrtSessionLike;
  readonly vocab: readonly string[];
  readonly makeTensor: OrtTensorFactory;
  readonly opts?: CardOcrEngineOptions;
}

interface RawDetBox {
  readonly minX: number;
  readonly minY: number;
  readonly maxX: number;
  readonly maxY: number;
  readonly bw: number;
  readonly bh: number;
}

export function buildPpOcrVocab(dictText: string): string[] {
  const raw = dictText.split(/\r?\n/);
  // Drop trailing empty newline only; preserve meaningful lines.
  while (raw.length > 0 && raw[raw.length - 1] === "") raw.pop();
  return ["<blank>", ...raw, " "];
}

function isValidLuhnDigits(digits: string): boolean {
  const n = digits.length;
  if (n < 13 || n > 19) return false;
  let sum = 0;
  let nonzero = 0;
  for (let i = 0; i < n; i++) {
    const code = digits.charCodeAt(n - 1 - i) - 48;
    if (code < 0 || code > 9) return false;
    if (code > 0) nonzero += 1;
    let term = i % 2 === 1 ? code * 2 : code;
    if (term > 9) term -= 9;
    sum += term;
  }
  return nonzero > 0 && sum % 10 === 0;
}

function extractStrictPanDigits(text: string): { digits: string; nonPanChars: number } {
  const trimmed = text.trim();
  let digits = "";
  let nonPanChars = 0;
  for (let i = 0; i < trimmed.length; i++) {
    const ch = trimmed[i];
    if (ch >= "0" && ch <= "9") digits += ch;
    else if (ch === " " || ch === "-" || ch === "\t") continue;
    else nonPanChars += 1;
  }
  return { digits, nonPanChars };
}

function findDetBoxes(prob: ArrayLike<number>, w: number, h: number): RawDetBox[] {
  const visited = new Uint8Array(w * h);
  const stack: number[] = [];
  const boxes: RawDetBox[] = [];

  for (let y = 0; y < h; y++) {
    for (let x = 0; x < w; x++) {
      const idx = y * w + x;
      if (visited[idx] || (prob[idx] as number) < DET_THRESH) continue;
      let minX = x;
      let maxX = x;
      let minY = y;
      let maxY = y;
      let sum = 0;
      let cnt = 0;
      stack.push(idx);
      visited[idx] = 1;
      while (stack.length > 0) {
        const cur = stack.pop()!;
        const cx = cur % w;
        const cy = (cur - cx) / w;
        sum += prob[cur] as number;
        cnt += 1;
        if (cx < minX) minX = cx;
        if (cx > maxX) maxX = cx;
        if (cy < minY) minY = cy;
        if (cy > maxY) maxY = cy;
        if (cx > 0 && !visited[cur - 1] && (prob[cur - 1] as number) >= DET_THRESH) {
          visited[cur - 1] = 1;
          stack.push(cur - 1);
        }
        if (cx + 1 < w && !visited[cur + 1] && (prob[cur + 1] as number) >= DET_THRESH) {
          visited[cur + 1] = 1;
          stack.push(cur + 1);
        }
        if (cy > 0 && !visited[cur - w] && (prob[cur - w] as number) >= DET_THRESH) {
          visited[cur - w] = 1;
          stack.push(cur - w);
        }
        if (cy + 1 < h && !visited[cur + w] && (prob[cur + w] as number) >= DET_THRESH) {
          visited[cur + w] = 1;
          stack.push(cur + w);
        }
      }
      const bw = maxX - minX + 1;
      const bh = maxY - minY + 1;
      if (cnt >= 12 && bw >= 10 && bh >= 5 && sum / Math.max(1, cnt) >= DET_MIN_SCORE) {
        boxes.push({ minX, minY, maxX, maxY, bw, bh });
      }
    }
  }
  boxes.sort((a, b) => (Math.abs(a.minY - b.minY) < 12 ? a.minX - b.minX : a.minY - b.minY));
  return boxes;
}

function buildDetInput(
  rgba: Uint8ClampedArray,
  ow: number,
  oh: number,
  dw: number,
  dh: number,
): Float32Array {
  const hw = dw * dh;
  const f32 = new Float32Array(3 * hw);
  for (let dy = 0; dy < dh; dy++) {
    const sy = ((dy + 0.5) * oh) / dh - 0.5;
    const sy0 = Math.max(0, Math.min(oh - 1, Math.floor(sy)));
    const sy1 = Math.max(0, Math.min(oh - 1, sy0 + 1));
    const fy = Math.max(0, Math.min(1, sy - sy0));
    for (let dx = 0; dx < dw; dx++) {
      const sx = ((dx + 0.5) * ow) / dw - 0.5;
      const sx0 = Math.max(0, Math.min(ow - 1, Math.floor(sx)));
      const sx1 = Math.max(0, Math.min(ow - 1, sx0 + 1));
      const fx = Math.max(0, Math.min(1, sx - sx0));
      const o = dy * dw + dx;
      const i00 = (sy0 * ow + sx0) * 4;
      const i10 = (sy0 * ow + sx1) * 4;
      const i01 = (sy1 * ow + sx0) * 4;
      const i11 = (sy1 * ow + sx1) * 4;
      for (let c = 0; c < 3; c++) {
        const val =
          (rgba[i00 + c] * (1 - fx) + rgba[i10 + c] * fx) * (1 - fy) +
          (rgba[i01 + c] * (1 - fx) + rgba[i11 + c] * fx) * fy;
        f32[c * hw + o] = (val / 255.0 - DET_MEAN[c]) / DET_STD[c];
      }
    }
  }
  return f32;
}

function buildRecCropInput(
  rgba: Uint8ClampedArray,
  ow: number,
  oh: number,
  bx0: number,
  by0: number,
  bx1: number,
  by1: number,
): { f32: Float32Array; tw: number } {
  const cw = Math.max(1, bx1 - bx0 + 1);
  const ch = Math.max(1, by1 - by0 + 1);
  let tw = Math.max(32, Math.min(REC_MAX_WIDTH, Math.round(cw * (REC_HEIGHT / ch))));
  tw = Math.ceil(tw / 8) * 8;
  const hw = REC_HEIGHT * tw;
  const f32 = new Float32Array(3 * hw);
  for (let dy = 0; dy < REC_HEIGHT; dy++) {
    const sy = by0 + ((dy + 0.5) * ch) / REC_HEIGHT - 0.5;
    const sy0 = Math.max(0, Math.min(oh - 1, Math.floor(sy)));
    const sy1 = Math.max(0, Math.min(oh - 1, sy0 + 1));
    const fy = Math.max(0, Math.min(1, sy - sy0));
    for (let dx = 0; dx < tw; dx++) {
      const sx = bx0 + ((dx + 0.5) * cw) / tw - 0.5;
      const sx0 = Math.max(0, Math.min(ow - 1, Math.floor(sx)));
      const sx1 = Math.max(0, Math.min(ow - 1, sx0 + 1));
      const fx = Math.max(0, Math.min(1, sx - sx0));
      const o = dy * tw + dx;
      const i00 = (sy0 * ow + sx0) * 4;
      const i10 = (sy0 * ow + sx1) * 4;
      const i01 = (sy1 * ow + sx0) * 4;
      const i11 = (sy1 * ow + sx1) * 4;
      for (let c = 0; c < 3; c++) {
        const val =
          (rgba[i00 + c] * (1 - fx) + rgba[i10 + c] * fx) * (1 - fy) +
          (rgba[i01 + c] * (1 - fx) + rgba[i11 + c] * fx) * fy;
        f32[c * hw + o] = (val / 255.0 - 0.5) / 0.5;
      }
    }
  }
  return { f32, tw };
}

async function recognizeBox(
  rgba: Uint8ClampedArray,
  ow: number,
  oh: number,
  bx0: number,
  by0: number,
  bx1: number,
  by1: number,
  recSession: OrtSessionLike,
  vocab: readonly string[],
  makeTensor: OrtTensorFactory,
): Promise<{ text: string; confidence: number }> {
  const { f32, tw } = buildRecCropInput(rgba, ow, oh, bx0, by0, bx1, by1);
  const inputTensor = makeTensor("float32", f32, [1, 3, REC_HEIGHT, tw]);
  let outTensor: OrtTensorLike | undefined;
  try {
    const out = await recSession.run({ [recSession.inputNames[0]]: inputTensor });
    outTensor = out[recSession.outputNames[0]];
    const dims = outTensor.dims;
    if (dims.length !== 3 || dims[2] !== vocab.length) {
      throw new Error(`PP-OCR vocab mismatch: model outputs ${dims[2]} classes, dict has ${vocab.length}`);
    }
    const T = dims[1];
    const C = dims[2];
    const data = outTensor.data;
    let prev = 0;
    let text = "";
    let confSum = 0;
    let confCnt = 0;
    for (let t = 0; t < T; t++) {
      let bestIdx = 0;
      let bestVal = -Infinity;
      const base = t * C;
      for (let k = 0; k < C; k++) {
        const v = data[base + k] as number;
        if (v > bestVal) {
          bestVal = v;
          bestIdx = k;
        }
      }
      if (bestIdx !== 0 && bestIdx !== prev) {
        text += vocab[bestIdx] ?? "";
        confSum += bestVal;
        confCnt += 1;
      }
      prev = bestIdx;
    }
    const confidence = confCnt > 0 ? Math.max(0, Math.min(100, Math.round((confSum / confCnt) * 100))) : 0;
    return { text: text.trim(), confidence };
  } finally {
    inputTensor.dispose?.();
    outTensor?.dispose?.();
    f32.fill(0);
  }
}

export async function runPpOcrOnRgba(params: PpOcrRunParams): Promise<CardOcrEngineResult> {
  const { image, detSession, recSession, vocab, makeTensor, opts } = params;
  const { width: ow, height: oh, rgba } = image;
  const t0 = performance.now();
  let peakWorkingBytes = rgba.byteLength;

  try {
    if (opts?.signal?.aborted) {
      throw new DOMException("OCR aborted", "AbortError");
    }
    if (ow < 32 || oh < 20 || rgba.byteLength < ow * oh * 4) {
      return {
        raw: { sideHint: opts?.sideHint ?? null, lines: [] },
        decodeMs: 0,
        inferenceMs: Math.round((performance.now() - t0) * 100) / 100,
        peakWorkingBytes,
        engineName: "ppocr-v3-det+v5-eslav-rec",
      };
    }

    const scale = Math.min(1.0, DET_MAX_SIDE / Math.max(ow, oh));
    const dw = Math.max(32, Math.round((ow * scale) / 32) * 32);
    const dh = Math.max(32, Math.round((oh * scale) / 32) * 32);
    const detInput = buildDetInput(rgba, ow, oh, dw, dh);
    peakWorkingBytes += detInput.byteLength;
    const detTensor = makeTensor("float32", detInput, [1, 3, dh, dw]);
    let detOutTensor: OrtTensorLike | undefined;
    let boxes: RawDetBox[];
    try {
      const detOut = await detSession.run({ [detSession.inputNames[0]]: detTensor });
      detOutTensor = detOut[detSession.outputNames[0]];
      boxes = findDetBoxes(detOutTensor.data, dw, dh);
    } finally {
      detTensor.dispose?.();
      detOutTensor?.dispose?.();
      detInput.fill(0);
    }

    if (opts?.signal?.aborted) {
      throw new DOMException("OCR aborted", "AbortError");
    }

    const sx = ow / dw;
    const sy = oh / dh;
    const recognizedLines: card_ocr_OcrTextLine[] = [];

    for (const b of boxes) {
      if (opts?.signal?.aborted) {
        throw new DOMException("OCR aborted", "AbortError");
      }
      const isWideLine = b.bw / Math.max(1, b.bh) >= 4.0;
      const expandAndRec = async (pxR: number, pyR: number) => {
        const px = Math.round(b.bh * pxR);
        const py = Math.round(b.bh * pyR);
        const bx0 = Math.max(0, Math.round((b.minX - px) * sx));
        const by0 = Math.max(0, Math.round((b.minY - py) * sy));
        const bx1 = Math.min(ow - 1, Math.round((b.maxX + px) * sx));
        const by1 = Math.min(oh - 1, Math.round((b.maxY + py) * sy));
        return recognizeBox(rgba, ow, oh, bx0, by0, bx1, by1, recSession, vocab, makeTensor);
      };

      if (!isWideLine) {
        const r = await expandAndRec(0.55, 0.45);
        if (r.text.length >= 2) recognizedLines.push(r);
        continue;
      }

      // For wide candidate PAN lines, test a bounded set of DBNet unclip expansions.
      // Never pick between conflicting Luhn-valid PANs — drop the line if they disagree.
      const variants = [
        await expandAndRec(0.55, 0.45),
        await expandAndRec(0.6, 1.0),
        await expandAndRec(0.7, 1.2),
      ];
      const validPans = new Map<string, { line: card_ocr_OcrTextLine; count: number }>();
      for (const v of variants) {
        const { digits, nonPanChars } = extractStrictPanDigits(v.text);
        if (nonPanChars <= 2 && isValidLuhnDigits(digits)) {
          const prev = validPans.get(digits);
          if (!prev) validPans.set(digits, { line: v, count: 1 });
          else {
            prev.count += 1;
            if (v.confidence > prev.line.confidence) prev.line = v;
          }
        }
      }
      if (validPans.size === 1) {
        const only = [...validPans.values()][0];
        if (only.line.text.length >= 2) recognizedLines.push(only.line);
      } else if (validPans.size === 0) {
        // No Luhn-valid PAN; keep the highest-confidence standard crop for non-PAN lines (e.g. bank/holder).
        const best = variants[0];
        if (best.text.length >= 2) recognizedLines.push(best);
      }
      // If validPans.size > 1 (conflicting valid PANs), emit nothing for this box.
    }

    return {
      raw: { sideHint: opts?.sideHint ?? null, lines: recognizedLines },
      decodeMs: 0,
      inferenceMs: Math.round((performance.now() - t0) * 100) / 100,
      peakWorkingBytes,
      engineName: "ppocr-v3-det+v5-eslav-rec",
    };
  } finally {
    if (rgba.byteLength) rgba.fill(0);
  }
}
