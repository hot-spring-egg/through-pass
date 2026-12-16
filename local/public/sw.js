// 来校パス（サーバーなし版）の Service Worker
// 外（Wi-Fi のない場所）でも開けるように、画面のファイルをすべて端末に保存する（データは送らない・受け取らない）。
// ビルドのときに、保存するファイルの一覧と版（__PRECACHE__ / __VERSION__）が書き込まれる。
const PRECACHE = "__PRECACHE__";
const VERSION = "__VERSION__";
const CACHE = "through-pass-local-" + VERSION;
const BASE = new URL("./", self.location.href).pathname;
const FILES = Array.isArray(PRECACHE) ? PRECACHE : [];
/** 通信が遅いとき、この時間で待つのをやめて保存した画面を出す */
const NETWORK_TIMEOUT_MS = 3000;

self.addEventListener("install", (e) => {
  // 一覧のファイルをすべて保存できたときだけ、新しい版に切り替える
  e.waitUntil(
    caches
      .open(CACHE)
      .then((c) => c.addAll([BASE, ...FILES.map((f) => BASE + f)]))
      .then(() => self.skipWaiting()),
  );
});

self.addEventListener("activate", (e) => {
  e.waitUntil(
    caches
      .keys()
      .then((keys) => Promise.all(keys.filter((k) => k.startsWith("through-pass-local-") && k !== CACHE).map((k) => caches.delete(k))))
      .then(() => self.clients.claim()),
  );
});

function fromCache(request) {
  return caches.match(request, { ignoreSearch: true, ignoreVary: true });
}

function withTimeout(promise, ms) {
  return new Promise((resolve, reject) => {
    const t = setTimeout(() => reject(new Error("timeout")), ms);
    promise.then(
      (v) => {
        clearTimeout(t);
        resolve(v);
      },
      (err) => {
        clearTimeout(t);
        reject(err);
      },
    );
  });
}

self.addEventListener("fetch", (e) => {
  const url = new URL(e.request.url);
  if (e.request.method !== "GET" || url.origin !== self.location.origin || !url.pathname.startsWith(BASE)) return;
  // ファイル名に版が入っているもの（assets/）は、保存したものをそのまま使う
  if (url.pathname.startsWith(BASE + "assets/")) {
    e.respondWith(fromCache(e.request).then((r) => r || fetch(e.request)));
    return;
  }
  // 画面（HTML など）は、まず通信（3秒まで）、だめなら保存したもの。# の後ろはもともと送られない
  e.respondWith(
    withTimeout(fetch(e.request), NETWORK_TIMEOUT_MS)
      .then((res) => {
        if (res.ok) {
          const copy = res.clone();
          caches.open(CACHE).then((c) => c.put(e.request, copy));
        }
        return res;
      })
      .catch(() => fromCache(e.request).then((r) => r || Response.error())),
  );
});

// 画面から「通信なしで使う準備ができているか」をたずねられたら答える
self.addEventListener("message", (e) => {
  if (e.data?.type !== "ready?") return;
  e.waitUntil(
    caches
      .open(CACHE)
      .then((c) => Promise.all(FILES.map((f) => c.match(BASE + f))))
      .then((list) => e.source?.postMessage({ type: "ready", ok: FILES.length > 0 && list.every(Boolean), version: VERSION })),
  );
});
