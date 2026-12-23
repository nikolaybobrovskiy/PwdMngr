// Build-time placeholders replaced by the Vite precache plugin.
const CACHE_NAME = "__PWDMNGR_CACHE_NAME__";
const PRECACHE_URLS = /*__PWDMNGR_PRECACHE_URLS__*/ [
  "/",
  "/manifest.webmanifest",
  "/icon-192.png",
  "/icon-512.png",
  "/icon.svg",
];
// Separate content-versioned cache for offline OCR engine & language models
// so routine app releases do not re-download ~9.5 MB of unchanged model data.
const OCR_CACHE_NAME = "__PWDMNGR_OCR_CACHE_NAME__";
const OCR_PRECACHE_URLS = /*__PWDMNGR_OCR_PRECACHE_URLS__*/ [];

const BUILD = CACHE_NAME.slice("pwdmngr-v2-".length);
self.addEventListener("message", (event) => {
  if (event.data?.type === "build") event.ports[0]?.postMessage(BUILD);
  if (event.data?.type === "activate-build" && event.data.build === BUILD) {
    event.waitUntil(self.skipWaiting());
  }
});

// Cloudflare redirects /index.html to /. A followed redirect is not a
// valid response for a browser navigation, even if its final status is 200.
function shellRequest() {
  return new Request(new URL("/", self.location.origin), { redirect: "error", cache: "no-store" });
}

function isCacheableStaticResponse(resp) {
  if (!resp || !resp.ok || resp.redirected) return false;
  const ct = (resp.headers.get("content-type") || "").toLowerCase();
  // Never cache SPA fallback HTML as an OCR model/script asset.
  return !ct.includes("text/html");
}

async function precacheMissing(cacheName, urls, validateNonHtml) {
  const cache = await caches.open(cacheName);
  const missing = [];
  for (const u of urls) {
    const req = u === "/" ? shellRequest() : u;
    const hit = await cache.match(u);
    if (!hit) missing.push({ u, req });
  }
  await Promise.all(
    missing.map(async ({ u, req }) => {
      const resp = await fetch(req);
      if (validateNonHtml ? isCacheableStaticResponse(resp) : (resp.ok && !resp.redirected)) {
        await cache.put(u, resp);
      } else {
        throw new Error(`Failed to precache ${u}`);
      }
    }),
  );
}

self.addEventListener("install", (event) => {
  event.waitUntil(
    Promise.all([
      caches.open(CACHE_NAME).then((cache) => cache.addAll(PRECACHE_URLS.map((path) => path === "/" ? shellRequest() : path))),
      OCR_PRECACHE_URLS.length > 0 ? precacheMissing(OCR_CACHE_NAME, OCR_PRECACHE_URLS, true) : Promise.resolve(),
    ]),
  );
});

self.addEventListener("activate", (event) => {
  // Keep old generations: open pages can still depend on their original assets.
  // Never delete caches belonging to other applications on the same origin.
  event.waitUntil(self.clients.claim());
});

self.addEventListener("fetch", (event) => {
  const url = new URL(event.request.url);
  // Never cache authenticated API traffic; only serve same-origin GET static shell & assets.
  if (event.request.method !== "GET" || url.origin !== self.location.origin || url.pathname.startsWith("/api/")) {
    return;
  }

  // Use only this build's direct root, never the redirected HTML alias.
  if (event.request.mode === "navigate" || url.pathname === "/" || url.pathname === "/index.html") {
    event.respondWith(
      caches.open(CACHE_NAME).then(async (cache) => {
        const shell = await cache.match("/");
        if (shell?.status === 200 && !shell.redirected) return shell;
        return fetch(shellRequest());
      }),
    );
    return;
  }

  // Serve versioned OCR assets from the separate model cache.
  if (OCR_PRECACHE_URLS.includes(url.pathname) && !url.search) {
    event.respondWith(
      caches.open(OCR_CACHE_NAME).then((cache) => cache.match(event.request)).then(
        (cached) =>
          cached ||
          fetch(event.request).then((resp) => {
            if (isCacheableStaticResponse(resp)) {
              const clone = resp.clone();
              caches.open(OCR_CACHE_NAME).then((cache) => cache.put(event.request, clone));
            }
            return resp;
          }),
      ),
    );
    return;
  }

  // Only serve the public asset manifest, never store arbitrary GET responses.
  if (!PRECACHE_URLS.includes(url.pathname) || url.search) return;
  event.respondWith(
    caches.open(CACHE_NAME).then((cache) => cache.match(event.request)).then(
      (cached) =>
        cached ||
        fetch(event.request).then((resp) => {
          if (resp.ok) {
            const clone = resp.clone();
            caches.open(CACHE_NAME).then((cache) => cache.put(event.request, clone));
          }
          return resp;
        }),
    ),
  );
});
