// Build-time placeholders replaced by Vite writeBundle plugin with exact content-hashed assets
const CACHE_NAME = "__PWDMNGR_CACHE_NAME__";
const PRECACHE_URLS = /*__PWDMNGR_PRECACHE_URLS__*/ [
  "/",
  "/index.html",
  "/manifest.webmanifest",
  "/icon-192.png",
  "/icon-512.png",
  "/icon.svg",
];

const BUILD = CACHE_NAME.slice("pwdmngr-v2-".length);
self.addEventListener("message", (event) => {
  if (event.data?.type === "build") event.ports[0]?.postMessage(BUILD);
  if (event.data?.type === "activate-build" && event.data.build === BUILD) {
    event.waitUntil(self.skipWaiting());
  }
});

self.addEventListener("install", (event) => {
  event.waitUntil(
    caches.open(CACHE_NAME).then((cache) => cache.addAll(PRECACHE_URLS)),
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

  // A worker serves only its own immutable shell, not a newer network index.
  if (event.request.mode === "navigate" || url.pathname === "/" || url.pathname === "/index.html") {
    event.respondWith(
      caches.open(CACHE_NAME).then(async (cache) =>
        (await cache.match("/index.html")) || (await cache.match("/")) || fetch(event.request)),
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
