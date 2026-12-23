// Build-time placeholders replaced by the Vite precache plugin.
const CACHE_NAME = "__PWDMNGR_CACHE_NAME__";
const PRECACHE_URLS = /*__PWDMNGR_PRECACHE_URLS__*/ [
  "/",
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

// Cloudflare redirects /index.html to /. A followed redirect is not a
// valid response for a browser navigation, even if its final status is 200.
function shellRequest() {
  return new Request(new URL("/", self.location.origin), { redirect: "error", cache: "no-store" });
}

self.addEventListener("install", (event) => {
  const requests = PRECACHE_URLS.map((path) => path === "/" ? shellRequest() : path);
  event.waitUntil(caches.open(CACHE_NAME).then((cache) => cache.addAll(requests)));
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
