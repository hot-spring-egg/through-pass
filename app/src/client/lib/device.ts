import { ECDSA_PARAMS, API_AUTH_SCHEME, apiMessage, formatPassToken, passMessage, signMessage } from "../../shared/token";
import { ApiError } from "./api";
import { sha256Hex } from "../../shared/b64";

// 端末の鍵（取り出し不可）を IndexedDB に保存する。1台に複数の家族枠を登録できる。

export type DevicePass = { slotId: string; slotNo: number; children: string[]; key: CryptoKey; registeredAt: string };

const DB_NAME = "through-pass";
const STORE = "passes";

function openDb(): Promise<IDBDatabase> {
  return new Promise((resolve, reject) => {
    const req = indexedDB.open(DB_NAME, 1);
    req.onupgradeneeded = () => req.result.createObjectStore(STORE, { keyPath: "slotId" });
    req.onsuccess = () => resolve(req.result);
    req.onerror = () => reject(req.error);
  });
}

function tx<T>(mode: IDBTransactionMode, fn: (s: IDBObjectStore) => IDBRequest<T>): Promise<T> {
  return openDb().then(
    (db) =>
      new Promise<T>((resolve, reject) => {
        const t = db.transaction(STORE, mode);
        const r = fn(t.objectStore(STORE));
        r.onsuccess = () => resolve(r.result);
        r.onerror = () => reject(r.error);
      }),
  );
}

export const listPasses = () => tx<DevicePass[]>("readonly", (s) => s.getAll() as IDBRequest<DevicePass[]>);
export const savePass = (p: DevicePass) => tx("readwrite", (s) => s.put(p));
export const removePass = (slotId: string) => tx("readwrite", (s) => s.delete(slotId));

export async function createDeviceKey(): Promise<{ privateKey: CryptoKey; publicJwk: JsonWebKey }> {
  // extractable: false … 秘密鍵は端末の外に取り出せない
  const pair = (await crypto.subtle.generateKey(ECDSA_PARAMS, false, ["sign", "verify"])) as CryptoKeyPair;
  const jwk = await crypto.subtle.exportKey("jwk", pair.publicKey);
  return { privateKey: pair.privateKey, publicJwk: { kty: jwk.kty, crv: jwk.crv, x: jwk.x, y: jwk.y } };
}

/** サーバーとの時刻のずれ（秒）。スマホの時計がずれていても有効なQRを出すため */
let clockOffset = 0;
export function setServerTime(serverSec: number) {
  clockOffset = serverSec - Math.floor(Date.now() / 1000);
}
export function nowSec(): number {
  return Math.floor(Date.now() / 1000) + clockOffset;
}

/** 端末の鍵で署名してAPIを呼ぶ（本文があれば本文も署名に含める） */
export async function signedApi<T>(pass: DevicePass, path: string, body?: unknown): Promise<T> {
  const ts = nowSec();
  const method = body === undefined ? "GET" : "POST";
  const text = body === undefined ? "" : JSON.stringify(body);
  const sig = await signMessage(pass.key, apiMessage(method, path.split("?")[0], ts, text ? await sha256Hex(text) : ""));
  const res = await fetch(path, {
    method,
    headers: { authorization: `${API_AUTH_SCHEME} ${pass.slotId}.${ts}.${sig}`, ...(text ? { "content-type": "application/json" } : {}) },
    body: text || undefined,
  });
  const data = await res.json().catch(() => ({}));
  if (!res.ok) {
    const d = data as { error?: string; message?: string };
    throw new ApiError(res.status, d.error ?? "error", d.message ?? "エラーが起きました");
  }
  return data as T;
}

export async function makePassToken(pass: DevicePass, eventId: string): Promise<string> {
  const ts = nowSec();
  const sig = await signMessage(pass.key, passMessage(pass.slotId, eventId, ts));
  return formatPassToken({ slotId: pass.slotId, eventId, ts, sig });
}
