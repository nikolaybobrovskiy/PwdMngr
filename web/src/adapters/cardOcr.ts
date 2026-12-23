import type {
  card_ocr_CardOcrRawInput,
  card_ocr_OcrTextLine,
} from "../../../generated/ak0/ClientCore/ClientCore.ts";
import {
  getCompiledGlyphTemplates,
  normalizeGlyphPatch,
  UNIQUE_CYRILLIC,
  UNIQUE_LATIN,
  type CompiledGlyphTemplate,
} from "./ocrTemplates.ts";

/**
 * Gate 2 Replaceable Offline Bilingual Card OCR Adapter (Latin + Cyrillic).
 *
 * Design & Privacy Guarantees (A1, A3, A16, B12, R7):
 * - 100% local / airplane-mode capable: ZERO network calls, ZERO external scripts/CDNs.
 * - Strictly transient: raw RGBA image buffers are zeroized in `finally`; never saved to IDB/Cache.
 * - Replaceable engine contract (`CardOcrEngine`) behind `RunCardOcr(op_id)` / `CancelOp(op_id)`.
 * - Browser execution runs inside a short-lived disposable Web Worker (`ocrWorker.ts`) that is
 *   physically terminated via `worker.terminate()` on cancel, lock, hide, or completion.
 * - All card field validation (Luhn, expiration, active-only A16 bank match, CVV/PIN exclusion)
 *   lives strictly in AK0 (`ak0/card_ocr.ak0`).
 */

export interface CardOcrImageBuffer {
  readonly width: number;
  readonly height: number;
  readonly rgba: Uint8ClampedArray;
}

export interface CardOcrEngineOptions {
  readonly sideHint?: "front" | "back";
  readonly signal?: AbortSignal;
}

export interface CardOcrEngineResult {
  readonly raw: card_ocr_CardOcrRawInput;
  readonly decodeMs: number;
  readonly inferenceMs: number;
  readonly peakWorkingBytes: number;
  readonly engineName: string;
}

export interface CardOcrEngine {
  readonly name: string;
  readonly version: string;
  recognize(image: CardOcrImageBuffer, opts?: CardOcrEngineOptions): Promise<CardOcrEngineResult>;
  terminate(): void;
}

interface TextBand {
  y0: number;
  y1: number;
}

interface GlyphBox {
  readonly x0: number;
  readonly x1: number;
  readonly y0: number;
  readonly y1: number;
}

interface GlyphMatch {
  readonly bestDigit: { readonly ch: string; readonly score: number };
  readonly bestLatin: { readonly ch: string; readonly score: number };
  readonly bestCyrillic: { readonly ch: string; readonly score: number };
  readonly bestOverall: { readonly ch: string; readonly score: number; readonly group: string };
}

function dot(a: Float32Array, b: Float32Array): number {
  let s = 0;
  for (let i = 0; i < a.length; i++) s += a[i] * b[i];
  return s;
}

function scoreTemplate(
  patchVec: Float32Array,
  patchAspect: number,
  relMidY: number,
  relHeight: number,
  tpl: CompiledGlyphTemplate,
): number {
  if (tpl.ch === "-") {
    // Hyphen must be wide and vertically centered inside the line
    if (patchAspect < 1.2 || relHeight > 0.45 || relMidY < 0.28 || relMidY > 0.72) {
      return -1;
    }
    return 0.88;
  }
  const ncc = dot(patchVec, tpl.vec);
  const ratioDiff = Math.abs(Math.log(Math.max(0.15, patchAspect) / Math.max(0.15, tpl.aspectRatio)));
  // Mild aspect-ratio penalty keeps narrow glyphs (1, I, /) distinct from wide letters (0, M, Ш)
  const aspectPenalty = Math.min(0.28, ratioDiff * 0.14);
  return ncc - aspectPenalty;
}

function matchGlyph(
  patchVec: Float32Array,
  patchAspect: number,
  relMidY: number,
  relHeight: number,
  templates: readonly CompiledGlyphTemplate[],
): GlyphMatch {
  let bestDigit = { ch: "0", score: -2 };
  let bestLatin = { ch: "A", score: -2 };
  let bestCyrillic = { ch: "А", score: -2 };
  let bestOverall = { ch: "?", score: -2, group: "latin" };

  for (const tpl of templates) {
    const sc = scoreTemplate(patchVec, patchAspect, relMidY, relHeight, tpl);
    if (tpl.group === "digit" || tpl.group === "punct") {
      if (sc > bestDigit.score) bestDigit = { ch: tpl.ch, score: sc };
    }
    if (tpl.group === "latin" || tpl.group === "punct") {
      if (sc > bestLatin.score) bestLatin = { ch: tpl.ch, score: sc };
    }
    if (tpl.group === "cyrillic" || tpl.group === "punct") {
      if (sc > bestCyrillic.score) bestCyrillic = { ch: tpl.ch, score: sc };
    }
    if (sc > bestOverall.score) {
      bestOverall = { ch: tpl.ch, score: sc, group: tpl.group };
    }
  }
  return { bestDigit, bestLatin, bestCyrillic, bestOverall };
}

function extractLinesForPolarity(
  gray: Uint8Array,
  integral: Float64Array,
  width: number,
  height: number,
  dynamicRange: number,
  brightTextOnDark: boolean,
  templates: readonly CompiledGlyphTemplate[],
  opts?: CardOcrEngineOptions,
): { lines: card_ocr_OcrTextLine[]; binBytes: number } {
  const bin = new Uint8Array(width * height);
  const halfWin = Math.max(10, Math.min(24, Math.floor(Math.min(width, height) * 0.07)));
  // Adaptive contrast margin trims anti-aliased halos on sharp photos/fonts while staying sensitive on dim cards
  const contrastDelta = Math.max(24, Math.min(64, Math.round(dynamicRange * 0.28)));

  for (let y = 0; y < height; y++) {
    const y0 = Math.max(0, y - halfWin);
    const y1 = Math.min(height - 1, y + halfWin);
    const r0 = y0 * (width + 1);
    const r1 = (y1 + 1) * (width + 1);
    const rowOff = y * width;
    for (let x = 0; x < width; x++) {
      const x0 = Math.max(0, x - halfWin);
      const x1 = Math.min(width - 1, x + halfWin);
      const area = (y1 - y0 + 1) * (x1 - x0 + 1);
      const localMean =
        (integral[r1 + x1 + 1] - integral[r0 + x1 + 1] - integral[r1 + x0] + integral[r0 + x0]) /
        area;
      const px = gray[rowOff + x];
      const isInk = brightTextOnDark
        ? px > localMean + contrastDelta
        : px < localMean - contrastDelta;
      bin[rowOff + x] = isInk ? 1 : 0;
    }
  }

  // 3. Horizontal projection -> detect text line bands (ignoring small border artifacts
  //    and long vertical/horizontal card-to-table edges)
  const marginX = Math.floor(width * 0.02);
  const marginY = Math.floor(height * 0.02);
  const activeH = Math.max(1, height - 2 * marginY);
  const activeW = Math.max(1, width - 2 * marginX);

  // Exclude columns that behave like full-height card/table edges (> 35% ink vertically),
  // plus their immediate 1px anti-aliased/window halo neighbors so edge slivers don't read as "I".
  const rawIgnoreCol = new Uint8Array(width);
  const maxBorderColInk = Math.floor(activeH * 0.35);
  for (let x = marginX; x < width - marginX; x++) {
    let colTotal = 0;
    for (let y = marginY; y < height - marginY; y++) {
      colTotal += bin[y * width + x];
    }
    if (colTotal > maxBorderColInk) {
      rawIgnoreCol[x] = 1;
    }
  }
  const ignoreCol = new Uint8Array(width);
  for (let x = marginX; x < width - marginX; x++) {
    if (rawIgnoreCol[x] || rawIgnoreCol[x - 1] || rawIgnoreCol[x + 1]) {
      ignoreCol[x] = 1;
    }
  }

  const rowInk = new Int32Array(height);
  const maxBorderRowInk = Math.floor(activeW * 0.65);
  for (let y = marginY; y < height - marginY; y++) {
    let cnt = 0;
    const rowOff = y * width;
    for (let x = marginX; x < width - marginX; x++) {
      if (!ignoreCol[x]) cnt += bin[rowOff + x];
    }
    // Exclude solid horizontal card/table edges (> 65% ink across row)
    rowInk[y] = cnt > maxBorderRowInk ? 0 : cnt;
  }

  const rawBands: TextBand[] = [];
  const minRowInk = Math.max(4, Math.floor(width * 0.01));
  let inBand = false;
  let bandStart = 0;
  for (let y = marginY; y < height - marginY; y++) {
    if (rowInk[y] >= minRowInk) {
      if (!inBand) {
        inBand = true;
        bandStart = y;
      }
    } else if (inBand) {
      inBand = false;
      rawBands.push({ y0: bandStart, y1: y - 1 });
    }
  }
  if (inBand) rawBands.push({ y0: bandStart, y1: height - marginY - 1 });

  // Merge Cyrillic diacritic bands (Ё dots, Й breve) sitting directly above a main text line
  const bands: TextBand[] = [];
  for (let i = 0; i < rawBands.length; i++) {
    const cur = rawBands[i];
    const curH = cur.y1 - cur.y0 + 1;
    const next = rawBands[i + 1];
    if (next) {
      const nextH = next.y1 - next.y0 + 1;
      const gap = next.y0 - cur.y1 - 1;
      if (curH <= Math.max(5, nextH * 0.45) && gap <= Math.max(4, nextH * 0.55) && nextH >= 8) {
        next.y0 = cur.y0;
        continue;
      }
    }
    if (curH >= 7 && curH <= height * 0.35) {
      bands.push(cur);
    }
  }

  const recognizedLines: card_ocr_OcrTextLine[] = [];

  // 4. Per-line vertical column segmentation -> glyph matching -> word & script decoding
  for (const band of bands) {
    if (opts?.signal?.aborted) {
      throw new DOMException("OCR aborted", "AbortError");
    }
    const bandH = band.y1 - band.y0 + 1;
    const colInk = new Int32Array(width);
    for (let x = marginX; x < width - marginX; x++) {
      if (ignoreCol[x]) continue;
      let cnt = 0;
      for (let y = band.y0; y <= band.y1; y++) {
        cnt += bin[y * width + x];
      }
      colInk[x] = cnt;
    }

    const rawBoxes: GlyphBox[] = [];
    let inCol = false;
    let colStart = 0;
    for (let x = marginX; x < width - marginX; x++) {
      if (colInk[x] > 0) {
        if (!inCol) {
          inCol = true;
          colStart = x;
        }
      } else if (inCol) {
        inCol = false;
        const x0 = colStart;
        const x1 = x - 1;
        const gw = x1 - x0 + 1;
        // Allow wide touching-letter runs up to 6 chars wide for valley splitting
        if (gw <= bandH * 6.0) {
          rawBoxes.push({ x0, x1, y0: band.y0, y1: band.y1 });
        }
      }
    }

    // Split touching bold characters (common in OS/ClearType fonts) at vertical ink valleys
    const splitQueue = [...rawBoxes];
    const boxes: GlyphBox[] = [];
    const maxSingleGlyphW = Math.max(10, Math.round(bandH * 1.02));
    while (splitQueue.length > 0) {
      const seg = splitQueue.shift()!;
      const segW = seg.x1 - seg.x0 + 1;
      if (segW > maxSingleGlyphW && segW <= bandH * 6.0) {
        const lo = seg.x0 + Math.floor(segW * 0.28);
        const hi = seg.x0 + Math.ceil(segW * 0.72);
        let bestX = -1;
        let bestInk = Number.MAX_SAFE_INTEGER;
        for (let cx = lo; cx <= hi; cx++) {
          if (colInk[cx] < bestInk) {
            bestInk = colInk[cx];
            bestX = cx;
          }
        }
        if (bestX > seg.x0 + 2 && bestX < seg.x1 - 2 && bestInk <= Math.max(3, Math.floor(bandH * 0.35))) {
          splitQueue.unshift(
            { x0: seg.x0, x1: bestX - 1, y0: band.y0, y1: band.y1 },
            { x0: bestX + 1, x1: seg.x1, y0: band.y0, y1: band.y1 },
          );
          continue;
        }
      }
      // Tight vertical crop inside band
      let gy0 = band.y1;
      let gy1 = band.y0;
      let totalInk = 0;
      for (let y = band.y0; y <= band.y1; y++) {
        for (let cx = seg.x0; cx <= seg.x1; cx++) {
          if (bin[y * width + cx]) {
            if (y < gy0) gy0 = y;
            if (y > gy1) gy1 = y;
            totalInk += 1;
          }
        }
      }
      const gw = seg.x1 - seg.x0 + 1;
      const gh = gy1 - gy0 + 1;
      // Discard single-pixel noise specks or giant non-text card-chip blobs
      if (totalInk >= 3 && gw <= bandH * 1.9 && gh >= Math.max(2, bandH * 0.14)) {
        boxes.push({ x0: seg.x0, x1: seg.x1, y0: gy0, y1: gy1 });
      }
    }
    if (boxes.length < 2) continue;

    // Estimate character width to insert word spaces cleanly
    const widths = boxes.map((b) => b.x1 - b.x0 + 1).sort((a, b) => a - b);
    const medianW = widths[Math.floor(widths.length / 2)] || 8;
    const spaceGap = Math.max(3, medianW * 0.55);

    // Group boxes into space-separated tokens
    const tokens: Array<{ readonly boxes: GlyphBox[]; readonly matches: GlyphMatch[] }> = [];
    let curBoxes: GlyphBox[] = [];
    let curMatches: GlyphMatch[] = [];

    for (let i = 0; i < boxes.length; i++) {
      const b = boxes[i];
      if (i > 0) {
        const gap = b.x0 - boxes[i - 1].x1 - 1;
        if (gap >= spaceGap && curBoxes.length > 0) {
          tokens.push({ boxes: curBoxes, matches: curMatches });
          curBoxes = [];
          curMatches = [];
        }
      }
      const gw = b.x1 - b.x0 + 1;
      const gh = b.y1 - b.y0 + 1;
      const patch = new Float32Array(gw * gh);
      for (let py = 0; py < gh; py++) {
        const srcRow = (b.y0 + py) * width;
        for (let px = 0; px < gw; px++) {
          patch[py * gw + px] = bin[srcRow + b.x0 + px];
        }
      }
      const vec = normalizeGlyphPatch(patch, gw, gh);
      const relMidY = ((b.y0 + b.y1) * 0.5 - band.y0) / Math.max(1, bandH);
      const relHeight = gh / Math.max(1, bandH);
      const m = matchGlyph(vec, gw / Math.max(1, gh), relMidY, relHeight, templates);
      curBoxes.push(b);
      curMatches.push(m);
    }
    if (curBoxes.length > 0) {
      tokens.push({ boxes: curBoxes, matches: curMatches });
    }

    // Determine line-level script preference (Cyrillic vs Latin) from unique script cues
    let cyrVotes = 0;
    let latVotes = 0;
    for (const tok of tokens) {
      for (const m of tok.matches) {
        if (UNIQUE_CYRILLIC.has(m.bestCyrillic.ch) && m.bestCyrillic.score > m.bestLatin.score + 0.03) {
          cyrVotes += 1;
        } else if (UNIQUE_LATIN.has(m.bestLatin.ch) && m.bestLatin.score > m.bestCyrillic.score + 0.03) {
          latVotes += 1;
        }
      }
    }
    const linePreferCyrillic = cyrVotes > latVotes;

    // Decode each token in either Numeric or Line-Script mode
    const decodedTokens: string[] = [];
    let scoreSum = 0;
    let charCount = 0;

    for (const tok of tokens) {
      let digitBetter = 0;
      let hasSlash = false;
      for (const m of tok.matches) {
        const bestAlpha = linePreferCyrillic ? m.bestCyrillic.score : m.bestLatin.score;
        if (m.bestDigit.ch === "/" && m.bestDigit.score >= 0.45) hasSlash = true;
        if (m.bestDigit.score >= bestAlpha - 0.02) digitBetter += 1;
      }
      const numericToken = hasSlash || digitBetter / tok.matches.length >= 0.65;

      let word = "";
      for (const m of tok.matches) {
        if (numericToken) {
          word += m.bestDigit.ch;
          scoreSum += Math.max(0, m.bestDigit.score);
        } else if (linePreferCyrillic) {
          word += m.bestCyrillic.ch;
          scoreSum += Math.max(0, m.bestCyrillic.score);
        } else {
          word += m.bestLatin.ch;
          scoreSum += Math.max(0, m.bestLatin.score);
        }
        charCount += 1;
      }
      if (word.length > 0) decodedTokens.push(word);
    }

    const text = decodedTokens.join(" ").trim();
    if (text.length >= 2 && charCount > 0) {
      const avgSim = scoreSum / charCount;
      // Map normalized correlation [0.18..0.72] onto AK0 confidence [0..100]:
      // clean bitmap & OS sans/monospace fonts score 65..100, noisy/garbled patches stay < 50.
      const confidence = Math.max(0, Math.min(100, Math.round(((avgSim - 0.18) / 0.54) * 100)));
      recognizedLines.push({ text, confidence });
    }
  }

  return { lines: recognizedLines, binBytes: bin.byteLength };
}

/**
 * Pure offline Latin + Cyrillic bitmap/connected-component OCR kernel.
 * Runs cleanly in both a disposable Web Worker and Node.js benchmarks with zero DOM/network dependencies.
 * Always zeroizes `image.rgba` in `finally`.
 */
export function recognizeCardImageSync(
  image: CardOcrImageBuffer,
  opts?: CardOcrEngineOptions,
): CardOcrEngineResult {
  const tStart = performance.now();
  const { width, height, rgba } = image;
  let peakWorkingBytes = rgba.byteLength;

  try {
    if (opts?.signal?.aborted) {
      throw new DOMException("OCR aborted", "AbortError");
    }
    if (width < 32 || height < 20 || rgba.length < width * height * 4) {
      return {
        raw: { sideHint: opts?.sideHint ?? null, lines: [] },
        decodeMs: 0,
        inferenceMs: performance.now() - tStart,
        peakWorkingBytes,
        engineName: "pwdmngr-offline-bilingual-ocr-v1",
      };
    }

    // 1. Grayscale conversion + interior card background polarity estimation.
    // Sampling the interior (15%..85%) avoids flipping polarity when a dark card sits on a light table.
    const gray = new Uint8Array(width * height);
    peakWorkingBytes += gray.byteLength;
    let interiorSum = 0;
    let interiorCnt = 0;
    let minLum = 255;
    let maxLum = 0;
    const ix0 = Math.floor(width * 0.15);
    const ix1 = Math.ceil(width * 0.85);
    const iy0 = Math.floor(height * 0.15);
    const iy1 = Math.ceil(height * 0.85);

    for (let y = 0; y < height; y++) {
      const rowOff = y * width;
      const inInteriorY = y >= iy0 && y < iy1;
      for (let x = 0; x < width; x++) {
        const idx4 = (rowOff + x) * 4;
        const lum = (rgba[idx4] * 77 + rgba[idx4 + 1] * 150 + rgba[idx4 + 2] * 29) >> 8;
        gray[rowOff + x] = lum;
        if (lum < minLum) minLum = lum;
        if (lum > maxLum) maxLum = lum;
        if (inInteriorY && x >= ix0 && x < ix1) {
          interiorSum += lum;
          interiorCnt += 1;
        }
      }
    }

    const bgMean = interiorCnt > 0 ? interiorSum / interiorCnt : 128;
    const primaryBrightTextOnDark = bgMean < 128;
    const dynamicRange = maxLum - minLum;

    // 2. Integral image for adaptive foreground binarization
    const integral = new Float64Array((width + 1) * (height + 1));
    peakWorkingBytes += integral.byteLength;
    for (let y = 0; y < height; y++) {
      let rowAcc = 0;
      const rowOff = y * width;
      const curRow = (y + 1) * (width + 1);
      const prevRow = y * (width + 1);
      for (let x = 0; x < width; x++) {
        rowAcc += gray[rowOff + x];
        integral[curRow + x + 1] = integral[prevRow + x + 1] + rowAcc;
      }
    }

    const templates = getCompiledGlyphTemplates();
    const first = extractLinesForPolarity(
      gray,
      integral,
      width,
      height,
      dynamicRange,
      primaryBrightTextOnDark,
      templates,
      opts,
    );
    peakWorkingBytes += first.binBytes;
    let recognizedLines = first.lines;

    // Fallback to the opposite polarity when the first pass finds no reliable lines
    const scorePass = (lines: readonly card_ocr_OcrTextLine[]) => {
      let strong = 0;
      let totalConf = 0;
      for (const l of lines) {
        if (l.confidence >= 60) strong += 1;
        totalConf += l.confidence;
      }
      return { strong, totalConf };
    };
    const firstScore = scorePass(recognizedLines);
    if (firstScore.strong === 0) {
      const second = extractLinesForPolarity(
        gray,
        integral,
        width,
        height,
        dynamicRange,
        !primaryBrightTextOnDark,
        templates,
        opts,
      );
      const secondScore = scorePass(second.lines);
      if (
        secondScore.strong > firstScore.strong ||
        (secondScore.strong === firstScore.strong && secondScore.totalConf > firstScore.totalConf)
      ) {
        recognizedLines = second.lines;
      }
    }

    return {
      raw: {
        sideHint: opts?.sideHint ?? null,
        lines: recognizedLines,
      },
      decodeMs: 0,
      inferenceMs: Math.round((performance.now() - tStart) * 100) / 100,
      peakWorkingBytes,
      engineName: "pwdmngr-offline-bilingual-ocr-v1",
    };
  } finally {
    // B12 / Privacy: ALWAYS zeroize raw card pixels immediately after OCR or abort (guard detached buffers).
    if (rgba.byteLength) rgba.fill(0);
  }
}

/**
 * Synchronous/in-process adapter implementing CardOcrEngine (used in Node tests/benchmarks
 * and as fallback when Web Workers are unavailable).
 */
export class InProcessOfflineCardOcrEngine implements CardOcrEngine {
  public readonly name = "pwdmngr-offline-bilingual-ocr-inprocess";
  public readonly version = "1.0.0";

  async recognize(image: CardOcrImageBuffer, opts?: CardOcrEngineOptions): Promise<CardOcrEngineResult> {
    return recognizeCardImageSync(image, opts);
  }

  terminate(): void {
    // No background worker to terminate
  }
}

/**
 * Browser disposable-worker CardOcrEngine:
 * - Spawns a short-lived Web Worker per scan
 * - Transfers raw image buffer (zero copy; main thread immediately loses pixel buffer)
 * - Terminates the worker immediately on CancelOp / AbortSignal / lock / hide or completion
 *   so zero OCR memory or card pixels remain resident!
 */
export class DisposableWorkerCardOcrEngine implements CardOcrEngine {
  public readonly name = "ppocr-v3-det+v5-eslav-rec";
  public readonly version = "v3+v5-eslav";
  private activeWorker: Worker | null = null;
  private activeReject: ((reason?: unknown) => void) | null = null;

  async recognize(image: CardOcrImageBuffer, opts?: CardOcrEngineOptions): Promise<CardOcrEngineResult> {
    if (opts?.signal?.aborted) {
      if (image.rgba.byteLength) image.rgba.fill(0);
      throw new DOMException("OCR aborted", "AbortError");
    }
    if (typeof Worker === "undefined") {
      if (image.rgba.byteLength) image.rgba.fill(0);
      throw new Error("Web Worker unavailable for offline OCR");
    }

    this.terminate();
    let worker: Worker;
    try {
      worker = new Worker(new URL("../worker/ocrWorker.ts", import.meta.url), {
        type: "module",
      });
    } catch (err) {
      if (image.rgba.byteLength) image.rgba.fill(0);
      throw err instanceof Error ? err : new Error("Failed to start OCR worker");
    }
    this.activeWorker = worker;

    return new Promise<CardOcrEngineResult>((resolve, reject) => {
      let settled = false;
      const timer = setTimeout(() => {
        settleReject(new Error("OCR timed out"));
      }, 90_000);
      const cleanup = () => {
        clearTimeout(timer);
        opts?.signal?.removeEventListener("abort", onAbort);
        if (this.activeWorker === worker) {
          this.activeWorker = null;
          this.activeReject = null;
        }
        worker.terminate();
      };
      const settleReject = (err: unknown) => {
        if (settled) return;
        settled = true;
        cleanup();
        reject(err);
      };
      const onAbort = () => {
        settleReject(new DOMException("OCR aborted", "AbortError"));
      };
      this.activeReject = settleReject;
      opts?.signal?.addEventListener("abort", onAbort, { once: true });

      worker.onmessage = (ev: MessageEvent<{ ok: boolean; result?: CardOcrEngineResult; error?: string }>) => {
        if (settled) return;
        settled = true;
        cleanup();
        if (ev.data?.ok && ev.data.result) {
          resolve(ev.data.result);
        } else {
          reject(new Error(ev.data?.error ?? "OCR worker failed"));
        }
      };
      worker.onmessageerror = () => {
        settleReject(new Error("OCR worker message error"));
      };
      worker.onerror = (err) => {
        settleReject(new Error(err.message || "OCR worker error"));
      };

      try {
        // Copy into an isolated transferable buffer and wipe caller's view immediately
        const owned = new Uint8ClampedArray(image.rgba);
        if (image.rgba.byteLength) image.rgba.fill(0);
        worker.postMessage(
          {
            width: image.width,
            height: image.height,
            rgbaBuffer: owned.buffer,
            sideHint: opts?.sideHint,
          },
          [owned.buffer],
        );
      } catch (err) {
        if (image.rgba.byteLength) image.rgba.fill(0);
        settleReject(err instanceof Error ? err : new Error("Failed to send image to OCR worker"));
      }
    });
  }

  terminate(): void {
    const reject = this.activeReject;
    this.activeReject = null;
    if (this.activeWorker) {
      const worker = this.activeWorker;
      this.activeWorker = null;
      worker.terminate();
    }
    if (reject) {
      reject(new DOMException("OCR terminated", "AbortError"));
    }
  }
}

/**
 * Decode a browser File/Blob or Video frame into a transient RGBA CardOcrImageBuffer
 * constrained by BOTH maxWidth and maxPixels (never upscaling small inputs),
 * then immediately releases the canvas and ImageBitmap.
 */
export async function decodeImageSourceToTransientRgba(
  source: Blob | HTMLVideoElement | HTMLCanvasElement,
  maxWidth = 1280,
  maxPixels = 1_500_000,
): Promise<{ readonly buffer: CardOcrImageBuffer; readonly decodeMs: number }> {
  const t0 = performance.now();
  let bitmap: ImageBitmap | null = null;
  let srcW = 0;
  let srcH = 0;
  let left = 0;
  let top = 0;
  let drawable: CanvasImageSource;

  if (typeof HTMLCanvasElement !== "undefined" && source instanceof HTMLCanvasElement) {
    srcW = source.width;
    srcH = source.height;
    drawable = source;
  } else if (typeof HTMLVideoElement !== "undefined" && source instanceof HTMLVideoElement) {
    // Match the centred object-fit: cover viewfinder, not the entire portrait feed.
    const ratio = 640 / 404;
    srcW = Math.min(source.videoWidth, source.videoHeight * ratio);
    srcH = srcW / ratio;
    left = (source.videoWidth - srcW) / 2;
    top = (source.videoHeight - srcH) / 2;
    drawable = source;
  } else {
    bitmap = await createImageBitmap(source as Blob);
    srcW = bitmap.width;
    srcH = bitmap.height;
    drawable = bitmap;
  }

  const widthScale = srcW > maxWidth ? maxWidth / srcW : 1;
  const area = srcW * srcH;
  const areaScale = area > maxPixels ? Math.sqrt(maxPixels / area) : 1;
  const scale = Math.min(1, widthScale, areaScale);
  const w = Math.max(32, Math.round(srcW * scale));
  const h = Math.max(20, Math.round(srcH * scale));
  const canvas = document.createElement("canvas");
  canvas.width = w;
  canvas.height = h;
  const ctx = canvas.getContext("2d", { willReadFrequently: true });
  if (!ctx) {
    bitmap?.close();
    throw new Error("Canvas 2D context unavailable");
  }
  try {
    ctx.drawImage(drawable, left, top, srcW, srcH, 0, 0, w, h);
    const imgData = ctx.getImageData(0, 0, w, h);
    return {
      buffer: { width: w, height: h, rgba: imgData.data },
      decodeMs: Math.round((performance.now() - t0) * 100) / 100,
    };
  } finally {
    ctx.clearRect(0, 0, w, h);
    canvas.width = 0;
    canvas.height = 0;
    bitmap?.close();
  }
}
