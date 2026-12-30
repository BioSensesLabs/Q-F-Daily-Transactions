// Qidra wu Fakhara service worker: makes the app start fast and open without a connection.
//  - pages (HTML): network first, cached copy if the network is slow or down
//  - versioned scripts / styles (?v=…), fonts, icons, Firebase bundle: cache first
// Firebase data itself is never cached here.
const CACHE = "qf-static-v1";
const SHELL = ["./", "./index.html", "./manifest.webmanifest", "./assets/logo.jpg", "./assets/icons/icon-192.png"];

self.addEventListener("install", (e) => {
  e.waitUntil(caches.open(CACHE).then((c) => c.addAll(SHELL).catch(() => {})).then(() => self.skipWaiting()));
});
self.addEventListener("activate", (e) => {
  e.waitUntil(caches.keys().then((ks) => Promise.all(ks.filter((k) => k !== CACHE).map((k) => caches.delete(k)))).then(() => self.clients.claim()));
});

async function putVersioned(cache, req, res) {
  // keep only the newest ?v= copy of a script or style sheet
  const url = new URL(req.url);
  if (url.search) {
    const keys = await cache.keys();
    await Promise.all(keys.filter((k) => { const u = new URL(k.url); return u.pathname === url.pathname && u.search !== url.search; }).map((k) => cache.delete(k)));
  }
  await cache.put(req, res);
}

self.addEventListener("fetch", (e) => {
  const req = e.request;
  if (req.method !== "GET") return;
  const url = new URL(req.url);
  if (url.origin !== self.location.origin) return;

  if (req.mode === "navigate") {
    e.respondWith((async () => {
      const cache = await caches.open(CACHE);
      try {
        const ctl = new AbortController();
        const timer = setTimeout(() => ctl.abort(), 4000);
        const res = await fetch(req, { signal: ctl.signal });
        clearTimeout(timer);
        if (res.ok) cache.put(req, res.clone());
        return res;
      } catch (_) {
        return (await cache.match(req, { ignoreSearch: true })) || (await cache.match("./index.html")) || Response.error();
      }
    })());
    return;
  }

  e.respondWith((async () => {
    const cache = await caches.open(CACHE);
    const hit = await cache.match(req);
    if (hit) return hit;
    try {
      const res = await fetch(req);
      if (res.ok) putVersioned(cache, req, res.clone());
      return res;
    } catch (err) {
      const any = await cache.match(req, { ignoreSearch: true });
      if (any) return any;
      throw err;
    }
  })());
});
