// 来校パス（サーバーなし版）の Service Worker
// 通信できないときでも開けるように、画面のファイルをキャッシュする（データは送らない・受け取らない）。
const CACHE = "through-pass-local-v2";
const BASE = new URL("./", self.location.href).pathname;
const PAGES = ["", "index.html", "scan.html", "admin.html"].map((p) => BASE + p);

self.addEventListener("install", (e) => {
  e.waitUntil(caches.open(CACHE).then((c) => c.addAll([BASE, BASE + "manifest.webmanifest", BASE + "icon-192.png"])).then(() => self.skipWaiting()));
});

self.addEventListener("activate", (e) => {
  e.waitUntil(
    caches.keys().then((keys) => Promise.all(keys.filter((k) => k !== CACHE).map((k) => caches.delete(k)))).then(() => self.clients.claim()),
  );
});

function cacheable(url) {
  return url.origin === self.location.origin && (PAGES.includes(url.pathname) || url.pathname.startsWith(BASE + "assets/"));
}

// 画面から「今の画面と使っているファイル」を受け取ってキャッシュする
self.addEventListener("message", (e) => {
  if (!e.data || e.data.type !== "cache" || !Array.isArray(e.data.urls)) return;
  const urls = e.data.urls.map((u) => new URL(u, self.location.href)).filter(cacheable).map((u) => u.pathname);
  e.waitUntil(caches.open(CACHE).then((c) => c.addAll([...new Set(urls)])).catch(() => {}));
});

self.addEventListener("fetch", (e) => {
  const url = new URL(e.request.url);
  if (e.request.method !== "GET" || url.origin !== self.location.origin) return;
  // まずネットワーク、だめならキャッシュ（# の後ろはもともと送られない）
  e.respondWith(
    fetch(e.request)
      .then((res) => {
        if (res.ok && cacheable(url)) {
          const copy = res.clone();
          caches.open(CACHE).then((c) => c.put(e.request, copy));
        }
        return res;
      })
      .catch(() => caches.match(e.request, { ignoreSearch: true, ignoreVary: true }).then((r) => r || Response.error())),
  );
});
