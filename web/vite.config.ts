import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { defineConfig, type Plugin } from "vite";

const __dirname = path.dirname(fileURLToPath(import.meta.url));

const OCR_ASSET_SPECS = [
  { src: "node_modules/tesseract.js/dist/worker.min.js", name: "worker.min.js" },
  { src: "node_modules/tesseract.js-core/tesseract-core-simd-lstm.wasm.js", name: "tesseract-core-simd-lstm.wasm.js" },
  { src: "node_modules/@tesseract.js-data/eng/4.0.0_best_int/eng.traineddata.gz", name: "eng.traineddata.gz" },
  { src: "node_modules/@tesseract.js-data/rus/4.0.0_best_int/rus.traineddata.gz", name: "rus.traineddata.gz" },
] as const;

function computeOcrAssets() {
  const hash = crypto.createHash("sha256");
  const files = OCR_ASSET_SPECS.map((spec) => {
    const abs = path.resolve(__dirname, spec.src);
    const bytes = fs.readFileSync(abs);
    hash.update(spec.name);
    hash.update(bytes);
    return { name: spec.name, bytes };
  });
  const ocrHash = hash.digest("hex").slice(0, 12);
  const ocrBase = `/ocr/${ocrHash}/`;
  return { ocrHash, ocrBase, files };
}

const OCR_BUNDLE = computeOcrAssets();

/**
 * Copies the exact pinned Tesseract.js 7.0.0 browser assets into dist/ocr/<content-hash>/
 * and injects:
 * - Main app precache manifest (PRECACHE_URLS) excluding /ocr/*
 * - Separate content-versioned OCR model cache manifest (OCR_CACHE_NAME / OCR_PRECACHE_URLS)
 * so first-visit Airplane Mode launch works without duplicating ~9.5 MB of models on every release.
 */
function injectSwPrecacheManifest(): Plugin {
  return {
    name: "pwdmngr-sw-precache",
    closeBundle() {
      const distDir = path.resolve(__dirname, "dist");
      const swPath = path.join(distDir, "sw.js");
      if (!fs.existsSync(swPath)) return;

      // Copy versioned OCR assets outside Vite's JS bundle graph
      const ocrDir = path.join(distDir, "ocr", OCR_BUNDLE.ocrHash);
      fs.mkdirSync(ocrDir, { recursive: true });
      const ocrUrls: string[] = [];
      for (const f of OCR_BUNDLE.files) {
        fs.writeFileSync(path.join(ocrDir, f.name), f.bytes);
        ocrUrls.push(`${OCR_BUNDLE.ocrBase}${f.name}`);
      }
      ocrUrls.sort();

      const urls = new Set<string>(["/", "/manifest.webmanifest"]);
      const hash = crypto.createHash("sha256");
      // Include OCR asset version in the build hash when models or engine change
      hash.update(fs.readFileSync(swPath));
      hash.update(`ocr:${OCR_BUNDLE.ocrHash}`);

      const walk = (dir: string) => {
        for (const entry of fs.readdirSync(dir, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name, "en"))) {
          const full = path.join(dir, entry.name);
          if (entry.isDirectory()) {
            const relDir = "/" + path.relative(distDir, full).replace(/\\/g, "/");
            if (relDir === "/ocr" || relDir.startsWith("/ocr/")) continue;
            walk(full);
          } else {
            const rel = "/" + path.relative(distDir, full).replace(/\\/g, "/");
            if (rel === "/sw.js" || rel === "/_headers" || rel.startsWith("/ocr/")) continue;
            // Hash the HTML bytes, but precache the document only at its
            // canonical URL. Workers static assets redirect /index.html to /.
            if (rel !== "/index.html") urls.add(rel);
            hash.update(rel);
            hash.update(fs.readFileSync(full));
          }
        }
      };
      walk(distDir);

      // Pin the open document to the same build as its worker. An activation
      // in another tab must not change the version displayed by this page.
      const build = hash.digest("hex").slice(0, 12);
      const cacheName = `pwdmngr-v2-${build}`;
      const ocrCacheName = `pwdmngr-ocr-${OCR_BUNDLE.ocrHash}`;
      const index = path.join(distDir, "index.html");
      const html = fs.readFileSync(index, "utf8");
      if (!html.includes("</head>")) throw new Error("Missing document head");
      fs.writeFileSync(
        index,
        html.replace(
          "</head>",
          `<meta name="pwdmngr-build" content="${build}"><meta name="pwdmngr-ocr-base" content="${OCR_BUNDLE.ocrBase}"></head>`,
        ),
      );
      const sortedUrls = [...urls].sort();
      let swText = fs.readFileSync(swPath, "utf8");
      swText = swText.replace('"__PWDMNGR_CACHE_NAME__"', JSON.stringify(cacheName));
      swText = swText.replace(
        /\/\*__PWDMNGR_PRECACHE_URLS__\*\/ \[[\s\S]*?\];/,
        `${JSON.stringify(sortedUrls, null, 2)};`,
      );
      swText = swText.replace('"__PWDMNGR_OCR_CACHE_NAME__"', JSON.stringify(ocrCacheName));
      swText = swText.replace(
        /\/\*__PWDMNGR_OCR_PRECACHE_URLS__\*\/ \[[\s\S]*?\];/,
        `${JSON.stringify(ocrUrls, null, 2)};`,
      );
      fs.writeFileSync(swPath, swText, "utf8");
    },
  };
}

export default defineConfig({
  define: {
    __PWDMNGR_OCR_BASE__: JSON.stringify(OCR_BUNDLE.ocrBase),
  },
  server: {
    fs: {
      allow: [path.resolve(__dirname, "..")],
    },
  },
  worker: {
    format: "es",
  },
  build: {
    target: "es2022",
    sourcemap: false,
  },
  plugins: [injectSwPrecacheManifest()],
});
