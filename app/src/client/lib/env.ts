/** LINE などのアプリ内ブラウザか */
export function inAppBrowser(): string | null {
  const ua = navigator.userAgent;
  if (/\bLine\//i.test(ua)) return "LINE";
  if (/FBAN|FBAV|FB_IAB/i.test(ua)) return "Facebook";
  if (/Instagram/i.test(ua)) return "Instagram";
  if (/Twitter/i.test(ua)) return "X";
  if (/YJApp|YahooJ/i.test(ua)) return "Yahoo!";
  return null;
}

/** ホーム画面から開いているか */
export function isStandalone(): boolean {
  return window.matchMedia("(display-mode: standalone)").matches || (navigator as unknown as { standalone?: boolean }).standalone === true;
}

export function isIos(): boolean {
  return /iPhone|iPad|iPod/.test(navigator.userAgent) || (navigator.platform === "MacIntel" && navigator.maxTouchPoints > 1);
}

export function registerServiceWorker() {
  // 安全な接続（https、または開発中の localhost）でだけ動く
  if ("serviceWorker" in navigator && window.isSecureContext) {
    navigator.serviceWorker
      .register("/sw.js")
      .then(() => navigator.serviceWorker.ready)
      .then((reg) => {
        // 今の画面と、使っているスクリプト・スタイルをキャッシュしてもらう
        const files = [...document.querySelectorAll<HTMLScriptElement | HTMLLinkElement>("script[src], link[rel=stylesheet], link[rel=modulepreload]")].map(
          (el) => (el instanceof HTMLScriptElement ? el.src : el.href),
        );
        reg.active?.postMessage({ type: "cache", urls: [location.pathname, ...files] });
      })
      .catch(() => {});
  }
}
