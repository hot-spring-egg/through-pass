import { fromB64url } from "../../shared/b64";
import { api } from "./api";
import { listPasses, signedApi } from "./device";
import { isIos, isStandalone } from "./env";

// プッシュ通知の許可と登録（設計書 12.6）

export type PushState = "unsupported" | "install-first" | "disabled" | "denied" | "off" | "on";

let keyCache: Promise<string | null> | null = null;
function serverKey(): Promise<string | null> {
  keyCache ??= api<{ publicKey: string | null }>("/api/push/key").then((r) => r.publicKey).catch(() => null);
  return keyCache;
}

export async function pushState(): Promise<PushState> {
  if (!("serviceWorker" in navigator) || !("PushManager" in window) || !("Notification" in window)) {
    // iPhone は、ホーム画面に追加したアプリでだけ通知を受け取れる
    return isIos() && !isStandalone() ? "install-first" : "unsupported";
  }
  if (!(await serverKey())) return "disabled";
  if (Notification.permission === "denied") return "denied";
  const reg = await navigator.serviceWorker.getRegistration();
  const sub = await reg?.pushManager.getSubscription();
  return sub && Notification.permission === "granted" ? "on" : "off";
}

/** 通知を許可して、このスマホに登録されている家族枠すべてに宛先を登録する */
export async function enablePush(): Promise<void> {
  const key = await serverKey();
  if (!key) throw new Error("通知は使えません");
  if ((await Notification.requestPermission()) !== "granted") throw new Error("通知が許可されませんでした");
  const reg = await navigator.serviceWorker.ready;
  const sub =
    (await reg.pushManager.getSubscription()) ?? (await reg.pushManager.subscribe({ userVisibleOnly: true, applicationServerKey: fromB64url(key) }));
  const json = sub.toJSON();
  for (const p of await listPasses()) {
    await signedApi(p, "/api/push/subscribe", { endpoint: json.endpoint, keys: json.keys });
  }
}

/** 許可済みなら、このスマホの家族枠すべてに宛先を登録し直す（機種変更や、家族枠を追加したとき用。確認の画面は出ない） */
export async function syncPush(): Promise<void> {
  if (Notification.permission !== "granted") return;
  const reg = await navigator.serviceWorker.getRegistration();
  const sub = await reg?.pushManager.getSubscription();
  if (!sub) return;
  const json = sub.toJSON();
  for (const p of await listPasses()) {
    await signedApi(p, "/api/push/subscribe", { endpoint: json.endpoint, keys: json.keys }).catch(() => {});
  }
}
