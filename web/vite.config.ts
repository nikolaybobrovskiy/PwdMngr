import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { defineConfig, type Plugin } from "vite";

const __dirname = path.dirname(fileURLToPath(import.meta.url));

const MODEL_MANIFEST = JSON.parse(
  fs.readFileSync(path.resolve(__dirname, "ocr-models/manifest.json"), "utf8"),
) as {
  readonly files: ReadonlyArray<{
    readonly name: string;
    readonly sha256: string;
  }>;
};

const OCR_ASSET_SPECS = [
  ...MODEL_MANIFEST.files.map((f) => ({
    src: `ocr-models/${f.name}`,
    name: f.name,
    expectedSha256: f.sha256,
  })),
  {
    src: "node_modules/onnxruntime-web/dist/ort-wasm-simd-threaded.mjs",
    name: "ort-wasm-simd-threaded.mjs",
    expectedSha256: undefined as string | undefined,
  },
  {
    src: "node_modules/onnxruntime-web/dist/ort-wasm-simd-threaded.wasm",
    name: "ort-wasm-simd-threaded.wasm",
    expectedSha256: undefined as string | undefined,
  },
] as const;

function computeOcrAssets() {
  const hash = crypto.createHash("sha256");
  const files = OCR_ASSET_SPECS.map((spec) => {
    const abs = path.resolve(__dirname, spec.src);
    const bytes = fs.readFileSync(abs);
    if (spec.expectedSha256) {
      const actual = crypto.createHash("sha256").update(bytes).digest("hex");
      if (actual !== spec.expectedSha256) {
        throw new Error(`OCR model SHA-256 mismatch for ${spec.name}: expected ${spec.expectedSha256}, got ${actual}`);
      }
    }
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
 * Copies the verified PP-OCR models (PP-OCRv3_mobile_det + eslav_PP-OCRv5_mobile_rec + dict.txt)
 * and the matching onnxruntime-web WASM runtime pair into dist/ocr/<content-hash>/,
 * keeping them out of the main app PRECACHE_URLS so routine releases stay tiny and fast.
 */
function injectSwPrecacheManifest(): Plugin {
  return {
    name: "pwdmngr-sw-precache",
    closeBundle() {
      const distDir = path.resolve(__dirname, "dist");
      const swPath = path.join(distDir, "sw.js");
      if (!fs.existsSync(swPath)) return;

      // Remove duplicate onnxruntime-web WASM emitted by Vite into /assets/;
      // ocrWorker strictly loads it from /ocr/<hash>/ via ort.env.wasm.wasmPaths.
      const assetsDir = path.join(distDir, "assets");
      if (fs.existsSync(assetsDir)) {
        for (const f of fs.readdirSync(assetsDir)) {
          if (f.startsWith("ort-wasm") && f.endsWith(".wasm")) {
            fs.unlinkSync(path.join(assetsDir, f));
          }
        }
      }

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
            // Ensure onnxruntime-web's 15 MB .wasm isn't duplicated in main /assets/ precache
            if (rel.startsWith("/assets/ort-wasm") && rel.endsWith(".wasm")) continue;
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
