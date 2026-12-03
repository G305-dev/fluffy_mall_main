const STATIC_CACHE = "fluffy-static-v1";
const POS_CACHE = "fluffy-pos-shell-v1";
const POS_PATH = "/admin/pos";

self.addEventListener("install", (event) => {
  event.waitUntil((async () => {
    const cache = await caches.open(STATIC_CACHE);
    await cache.addAll(["/offline.html", "/icon.png", "/images/product-placeholder.svg"]);
    /*
     * Registration starts after the first page has loaded. Save the protected
     * POS document and its Next.js bundles now so the very first online visit
     * is enough to reopen the installed POS offline later.
     */
    try {
      const response = await fetch(POS_PATH, { credentials: "include", cache: "no-store" });
      if (response.ok && new URL(response.url).pathname === POS_PATH) {
        const shell = await caches.open(POS_CACHE);
        await shell.put(POS_PATH, response.clone());
        const html = await response.text();
        const paths = [...html.matchAll(/(?:src|href)=["'](\/_next\/static\/[^"']+)["']/g)].map((match) => match[1]);
        await Promise.all(paths.map(async (path) => {
          try {
            const asset = await fetch(path, { credentials: "same-origin", cache: "no-store" });
            if (asset.ok) await cache.put(path, asset);
          } catch { /* The shell remains cached even if one optional asset fails. */ }
        }));
      }
    } catch { /* A later authenticated POS navigation will save the shell. */ }
    await self.skipWaiting();
  })());
});

self.addEventListener("activate", (event) => {
  event.waitUntil((async () => {
    const names = await caches.keys();
    await Promise.all(names.filter((name) => ![STATIC_CACHE, POS_CACHE].includes(name)).map((name) => caches.delete(name)));
    await self.clients.claim();
  })());
});

self.addEventListener("message", (event) => {
  if (event.data?.type === "CLEAR_POS_SHELL") {
    event.waitUntil(caches.delete(POS_CACHE).then(() => event.ports?.[0]?.postMessage({ ok: true })));
  }
});

self.addEventListener("fetch", (event) => {
  const request = event.request;
  const url = new URL(request.url);
  if (request.method !== "GET" || url.origin !== self.location.origin) return;

  if (request.mode === "navigate" && url.pathname === POS_PATH) {
    event.respondWith((async () => {
      try {
        const response = await fetch(request);
        if (response.ok && new URL(response.url).pathname === POS_PATH) {
          const cache = await caches.open(POS_CACHE);
          await cache.put(POS_PATH, response.clone());
        }
        return response;
      } catch {
        const cached = await caches.match(POS_PATH, { cacheName: POS_CACHE });
        return cached || caches.match("/offline.html", { cacheName: STATIC_CACHE });
      }
    })());
    return;
  }

  if (url.pathname.startsWith("/_next/static/")) {
    event.respondWith((async () => {
      const cache = await caches.open(STATIC_CACHE);
      const cached = await cache.match(request);
      if (cached) return cached;
      const response = await fetch(request);
      if (response.ok) await cache.put(request, response.clone());
      return response;
    })());
  }
});
