const STATIC_CACHE = "fluffy-static-v2";
const POS_CACHE = "fluffy-pos-shell-v1";
const POS_PATH = "/admin/pos";
const ORDERS_PATH = "/admin/orders";
const ORDERS_OFFLINE_PAGE = "/offline-orders.html";

async function savePosShell(response) {
  if (!response.ok || new URL(response.url).pathname !== POS_PATH) return false;
  const shell = await caches.open(POS_CACHE);
  await shell.put(POS_PATH, response.clone());
  const html = await response.clone().text();
  const paths = [...html.matchAll(/(?:src|href)=["'](\/_next\/static\/[^"']+)["']/g)].map((match) => match[1]);
  const assets = await caches.open(STATIC_CACHE);
  await Promise.all(paths.map(async (path) => {
    try {
      const asset = await fetch(path, { credentials: "same-origin", cache: "no-store" });
      if (asset.ok) await assets.put(path, asset);
    } catch { /* A single optional asset should not block caching the POS page. */ }
  }));
  return true;
}

async function fetchAndSavePosShell() {
  const response = await fetch(POS_PATH, { credentials: "include", cache: "no-store" });
  return savePosShell(response);
}

self.addEventListener("install", (event) => {
  event.waitUntil((async () => {
    const cache = await caches.open(STATIC_CACHE);
      await cache.addAll(["/offline.html", ORDERS_OFFLINE_PAGE, "/offline-orders.js", "/icon.png", "/images/product-placeholder.svg"]);
    /*
     * Registration starts after the first page has loaded. Save the protected
     * POS document and its Next.js bundles now so the very first online visit
     * is enough to reopen the installed POS offline later.
     */
    try { await fetchAndSavePosShell(); }
    catch { /* A later authenticated POS visit or message will save the shell. */ }
    await self.skipWaiting();
  })());
});

self.addEventListener("activate", (event) => {
  event.waitUntil((async () => {
    const names = await caches.keys();
    await Promise.all(names.filter((name) => ![STATIC_CACHE, POS_CACHE].includes(name)).map((name) => caches.delete(name)));
    await self.clients.claim();
    try { await fetchAndSavePosShell(); }
    catch { /* If unauthenticated, the POS page will request this after sign-in. */ }
  })());
});

self.addEventListener("message", (event) => {
  if (event.data?.type === "CLEAR_POS_SHELL") {
    event.waitUntil(caches.delete(POS_CACHE).then(() => event.ports?.[0]?.postMessage({ ok: true })));
  } else if (event.data?.type === "CACHE_POS_SHELL") {
    event.waitUntil(fetchAndSavePosShell()
      .then((saved) => event.ports?.[0]?.postMessage({ ok: saved }))
      .catch(() => event.ports?.[0]?.postMessage({ ok: false })));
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
        await savePosShell(response.clone()).catch(() => false);
        return response;
      } catch {
        const cached = await caches.match(POS_PATH, { cacheName: POS_CACHE });
        return cached || caches.match("/offline.html", { cacheName: STATIC_CACHE });
      }
    })());
    return;
  }

  if (request.mode === "navigate" && url.pathname === ORDERS_PATH) {
    event.respondWith((async () => {
      try {
        return await fetch(request);
      } catch {
        return (await caches.match(ORDERS_OFFLINE_PAGE, { cacheName: STATIC_CACHE })) ||
          caches.match("/offline.html", { cacheName: STATIC_CACHE });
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
