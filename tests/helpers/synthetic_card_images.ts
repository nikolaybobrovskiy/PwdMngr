import type { CardOcrImageBuffer } from "../../web/src/adapters/cardOcr.ts";
import { RAW_GLYPHS } from "../../web/src/adapters/ocrTemplates.ts";

/**
 * Deterministic synthetic ISO/IEC 7810 ID-1 (640x404) payment card image generator
 * for automated Gate 2 offline OCR tests and benchmarks (synthetic fictional data ONLY).
 */

const GLYPH_MAP = new Map<string, readonly string[]>();
for (const g of RAW_GLYPHS) {
  if (!GLYPH_MAP.has(g.ch)) GLYPH_MAP.set(g.ch, g.rows);
}

export interface SyntheticCardLine {
  readonly text: string;
  readonly x: number;
  readonly y: number;
  readonly scale: number;
}

export interface SyntheticCardSpec {
  readonly width?: number;
  readonly height?: number;
  readonly bgRgb: readonly [number, number, number];
  readonly fgRgb: readonly [number, number, number];
  readonly lines: readonly SyntheticCardLine[];
  readonly noiseLevel?: number; // 0..100 deterministic PRNG noise
}

export function renderSyntheticCardRgba(spec: SyntheticCardSpec): CardOcrImageBuffer {
  const width = spec.width ?? 640;
  const height = spec.height ?? 404;
  const rgba = new Uint8ClampedArray(width * height * 4);
  const [br, bg, bb] = spec.bgRgb;
  const [fr, fg, fb] = spec.fgRgb;

  // Deterministic LCG for reproducible noisy-card testing
  let seed = 0x51a7c0de;
  const nextRand = () => {
    seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0;
    return (seed & 0xff) / 255;
  };
  const noise = spec.noiseLevel ?? 0;

  // Fill background with subtle card gradient + optional noise
  for (let y = 0; y < height; y++) {
    const grad = Math.round(((y / height) - 0.5) * 14);
    for (let x = 0; x < width; x++) {
      const idx = (y * width + x) * 4;
      const n = noise > 0 ? Math.round((nextRand() - 0.5) * noise * 2) : 0;
      rgba[idx] = Math.max(0, Math.min(255, br + grad + n));
      rgba[idx + 1] = Math.max(0, Math.min(255, bg + grad + n));
      rgba[idx + 2] = Math.max(0, Math.min(255, bb + grad + n));
      rgba[idx + 3] = 255;
    }
  }

  for (const line of spec.lines) {
    let cursorX = line.x;
    const sc = Math.max(1, Math.round(line.scale));
    const charAdvance = 7 * sc + Math.max(2, Math.round(sc * 1.6));
    const spaceAdvance = 7 * sc;

    for (const rawCh of line.text.toUpperCase()) {
      if (rawCh === " ") {
        cursorX += spaceAdvance;
        continue;
      }
      const rows = GLYPH_MAP.get(rawCh);
      if (!rows) {
        cursorX += charAdvance;
        continue;
      }
      for (let ry = 0; ry < rows.length; ry++) {
        for (let rx = 0; rx < rows[ry].length; rx++) {
          if (rows[ry][rx] !== "#") continue;
          for (let dy = 0; dy < sc; dy++) {
            const py = line.y + ry * sc + dy;
            if (py < 0 || py >= height) continue;
            for (let dx = 0; dx < sc; dx++) {
              const px = cursorX + rx * sc + dx;
              if (px < 0 || px >= width) continue;
              const idx = (py * width + px) * 4;
              rgba[idx] = fr;
              rgba[idx + 1] = fg;
              rgba[idx + 2] = fb;
              rgba[idx + 3] = 255;
            }
          }
        }
      }
      cursorX += charAdvance;
    }
  }

  return { width, height, rgba };
}

/** Generate a synthetic Luhn-valid 16-digit test PAN from a 15-digit prefix. */
export function makeSyntheticLuhnPan(prefix15: string): string {
  const digits = prefix15.replace(/\D/g, "").slice(0, 15).split("").map(Number);
  let sum = 0;
  for (let i = 0; i < 15; i++) {
    let d = digits[14 - i];
    if (i % 2 === 0) {
      d *= 2;
      if (d > 9) d -= 9;
    }
    sum += d;
  }
  const check = (10 - (sum % 10)) % 10;
  const full = [...digits, check].join("");
  return `${full.slice(0, 4)} ${full.slice(4, 8)} ${full.slice(8, 12)} ${full.slice(12, 16)}`;
}
