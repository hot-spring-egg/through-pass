// 来校パスの Service Worker
// 画面（HTML/JS/CSS）は通信できないときのためにキャッシュする。API はキャッシュしない。
// 保護者の画面（/）と受付の画面（/scan）だけ。管理画面はキャッシュしない。
const CACHE = "through-pass-v4";
const PAGES = ["/", "/scan"];

self.addEventListener("install", (e) => {
  e.waitUntil(caches.open(CACHE).then((c) => c.addAll(["/", "/manifest.webmanifest", "/icon-192.png"])).then(() => self.skipWaiting()));
});

self.addEventListener("activate", (e) => {
  e.waitUntil(
    caches.keys().then((keys) => Promise.all(keys.filter((k) => k !== CACHE).map((k) => caches.delete(k)))).then(() => self.clients.claim()),
  );
});

// 画面から「今の画面と使っているファイル」を受け取ってキャッシュする（初めて開いたときでも、通信できないときに開けるように）
self.addEventListener("message", (e) => {
  if (!e.data || e.data.type !== "cache" || !Array.isArray(e.data.urls)) return;
  const urls = e.data.urls
    .map((u) => new URL(u, location.origin))
    .filter((u) => u.origin === location.origin && (PAGES.includes(u.pathname) || u.pathname.startsWith("/assets/")))
    .map((u) => u.pathname);
  e.waitUntil(caches.open(CACHE).then((c) => c.addAll([...new Set(urls)])).catch(() => {}));
});

self.addEventListener("fetch", (e) => {
  const url = new URL(e.request.url);
  if (e.request.method !== "GET" || url.origin !== location.origin || url.pathname.startsWith("/api/")) return;
  // まずネットワーク、だめならキャッシュ
  e.respondWith(
    fetch(e.request)
      .then((res) => {
        if (res.ok && (PAGES.includes(url.pathname) || url.pathname.startsWith("/assets/"))) {
          const copy = res.clone();
          caches.open(CACHE).then((c) => c.put(e.request, copy));
        }
        return res;
      })
      .catch(() =>
        caches.match(e.request).then((r) => {
          if (r) return r;
          // 受付の画面に、保護者の画面を出さない
          if (url.pathname.startsWith("/scan") || url.pathname.startsWith("/admin") || url.pathname.startsWith("/staff")) return Response.error();
          return caches.match("/");
        }),
      ),
  );
});
