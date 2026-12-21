import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { defineConfig, type Plugin } from "vite";

/**
 * Injects every built static asset (including ClientCore-*.wasm, ak0_wasm_kdf-*.wasm,
 * vaultWorker-*.js, ocrWorker-*.js, index-*.js, index-*.css, and PWA icons) into dist/sw.js
 * so first-visit Airplane Mode launch works immediately on iOS/Android/Desktop PWAs.
 */
function injectSwPrecacheManifest(): Plugin {
  return {
    name: "pwdmngr-sw-precache",
    closeBundle() {
      const distDir = path.resolve(__dirname, "dist");
      const swPath = path.join(distDir, "sw.js");
      if (!fs.existsSync(swPath)) return;

      const urls = new Set<string>(["/", "/index.html", "/manifest.webmanifest"]);
      const hash = crypto.createHash("sha256");

      const walk = (dir: string) => {
        for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
          const full = path.join(dir, entry.name);
          if (entry.isDirectory()) {
            walk(full);
          } else {
            const rel = "/" + path.relative(distDir, full).replace(/\\/g, "/");
            if (rel === "/sw.js" || rel === "/_headers") continue;
            urls.add(rel);
            hash.update(rel);
            hash.update(fs.readFileSync(full));
          }
        }
      };
      walk(distDir);

      const cacheName = `pwdmngr-v2-${hash.digest("hex").slice(0, 12)}`;
      const sortedUrls = [...urls].sort();
      let swText = fs.readFileSync(swPath, "utf8");
      swText = swText.replace('"__PWDMNGR_CACHE_NAME__"', JSON.stringify(cacheName));
      swText = swText.replace(
        /\/\*__PWDMNGR_PRECACHE_URLS__\*\/ \[[\s\S]*?\];/,
        `${JSON.stringify(sortedUrls, null, 2)};`,
      );
      fs.writeFileSync(swPath, swText, "utf8");
    },
  };
}

export default defineConfig({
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
