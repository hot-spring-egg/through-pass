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

/** アプリの置き場所（例：https://example.github.io/through-pass/） */
export function appBase(): string {
  return new URL("./", location.href).href.split("#")[0].split("?")[0];
}

export function registerServiceWorker() {
  // 安全な接続（https、または開発中の localhost）でだけ動く。画面のファイルをすべて端末に保存する
  if ("serviceWorker" in navigator && window.isSecureContext) navigator.serviceWorker.register("./sw.js").catch(() => {});
}

/** 通信のない場所でも画面を開けるように、画面のファイルがこの端末に保存されているか */
export async function offlineReady(timeoutMs = 15000): Promise<boolean> {
  if (!("serviceWorker" in navigator) || !window.isSecureContext) return false;
  const ask = async (): Promise<boolean> => {
    const reg = await navigator.serviceWorker.ready;
    const sw = reg.active;
    if (!sw) return false;
    return new Promise<boolean>((resolve) => {
      const onMsg = (e: MessageEvent) => {
        if (e.data?.type !== "ready") return;
        navigator.serviceWorker.removeEventListener("message", onMsg);
        resolve(!!e.data.ok);
      };
      navigator.serviceWorker.addEventListener("message", onMsg);
      sw.postMessage({ type: "ready?" });
    });
  };
  return Promise.race([ask(), new Promise<boolean>((r) => setTimeout(() => r(false), timeoutMs))]);
}

/** 端末のデータを消されにくくする（対応しているブラウザだけ） */
export function requestPersistentStorage() {
  navigator.storage?.persist?.().catch(() => {});
}

/** ファイルとして保存させる */
export function downloadText(name: string, text: string, type = "text/plain") {
  const url = URL.createObjectURL(new Blob([text], { type: `${type};charset=utf-8` }));
  const a = document.createElement("a");
  a.href = url;
  a.download = name;
  document.body.appendChild(a);
  a.click();
  a.remove();
  setTimeout(() => URL.revokeObjectURL(url), 1000);
}

/** 校務用パソコンに保存したファイル（file://）として開いているか */
export function isLocalFile(): boolean {
  return location.protocol === "file:";
}

/** 保護者のアプリのアドレスの初期値（公開するときのビルドで入れる。学校の情報ではない） */
export const DEFAULT_APP_URL: string = import.meta.env?.VITE_APP_URL || "";

/** https のアドレス（開発中の localhost は http でもよい）で、/ で終わること */
export function isAppUrl(u: string): boolean {
  return /^(https:\/\/[^\s#?]+|http:\/\/(localhost|127\.0\.0\.1)(:\d+)?(\/[^\s#?]*)?)\/$/.test(u) && !u.endsWith("//");
}

/** カードのQRに入れるアドレス。保存したファイルで開いているときは、設定したアドレスを使う */
export function cardAppUrl(saved: string): string {
  return isLocalFile() ? saved || DEFAULT_APP_URL : appBase();
}
