import { jstNow } from "../../shared/time";
import { randomB64url } from "../../shared/b64";
import { SYNC_BATCH, type OfflinePackage, type OfflineRecord } from "../../shared/offline";
import { api, ApiError } from "./api";

// 受付端末の中の保存場所（オフライン受付）。
// 判定用データ（行事の日だけ）・送っていない記録・最後に表示した行事の一覧を IndexedDB に置く。
// 保護者のスマホの鍵（through-pass）とは別のデータベースにする。

const DB_NAME = "through-pass-reception";
type Stored = { eventId: string; date: string; pkg: OfflinePackage; fetchedAt: number; offset: number };
type Meta = { key: string; value: unknown };

function openDb(): Promise<IDBDatabase> {
  return new Promise((resolve, reject) => {
    const req = indexedDB.open(DB_NAME, 1);
    req.onupgradeneeded = () => {
      req.result.createObjectStore("packages", { keyPath: "eventId" });
      req.result.createObjectStore("queue", { keyPath: "clientId" });
      req.result.createObjectStore("meta", { keyPath: "key" });
    };
    req.onsuccess = () => resolve(req.result);
    req.onerror = () => reject(req.error);
  });
}

function tx<T>(store: string, mode: IDBTransactionMode, fn: (s: IDBObjectStore) => IDBRequest<T>): Promise<T> {
  return openDb().then(
    (db) =>
      new Promise<T>((resolve, reject) => {
        const r = fn(db.transaction(store, mode).objectStore(store));
        r.onsuccess = () => resolve(r.result);
        r.onerror = () => reject(r.error);
      }),
  );
}

/** 通信できなかった（サーバーの返事がない）エラーか */
export function isNetworkError(e: unknown): boolean {
  return !(e instanceof ApiError) || e.status >= 500;
}

// ---- 判定用データ ----

/** 判定用データを取り込む（refresh は自動の取り直し） */
export async function downloadPackage(eventId: string, refresh = false): Promise<Stored> {
  const pkg = await api<OfflinePackage>(`/api/scan/events/${eventId}/offline${refresh ? "?refresh=1" : ""}`);
  const stored: Stored = { eventId, date: pkg.event.date, pkg, fetchedAt: Date.now(), offset: pkg.serverTime - Math.floor(Date.now() / 1000) };
  await tx("packages", "readwrite", (s) => s.put(stored));
  return stored;
}

export async function loadPackage(eventId: string): Promise<Stored | null> {
  const p = await tx<Stored | undefined>("packages", "readonly", (s) => s.get(eventId) as IDBRequest<Stored | undefined>);
  return p && p.date === jstNow().date ? p : null;
}

/** 行事の日を過ぎた判定用データを消す（端末に残さない） */
export async function purgeOldPackages(): Promise<void> {
  const today = jstNow().date;
  const all = await tx<Stored[]>("packages", "readonly", (s) => s.getAll() as IDBRequest<Stored[]>);
  for (const p of all) if (p.date !== today) await tx("packages", "readwrite", (s) => s.delete(p.eventId));
}

/** サーバーの時計に合わせた今の時刻（秒） */
export function serverNowSec(p: Stored): number {
  return Math.floor(Date.now() / 1000) + p.offset;
}

// ---- 送っていない記録 ----

export function newClientId(): string {
  return `r_${randomB64url(15)}`;
}

export const listQueue = () => tx<OfflineRecord[]>("queue", "readonly", (s) => s.getAll() as IDBRequest<OfflineRecord[]>);
export const enqueue = (r: OfflineRecord) => tx("queue", "readwrite", (s) => s.put(r));

/** 送っていない記録をサーバーに送る。受け付けられなかった記録の数を返す */
export async function syncQueue(): Promise<{ sent: number; rejected: number; left: number }> {
  const queue = (await listQueue()).sort((a, b) => a.at.localeCompare(b.at));
  let sent = 0;
  let rejected = 0;
  for (let i = 0; i < queue.length; i += SYNC_BATCH) {
    const chunk = queue.slice(i, i + SYNC_BATCH);
    const res = await api<{ accepted: string[]; rejected: { clientId: string; reason: string }[] }>("/api/scan/sync", {
      body: { records: chunk.map((r) => ({ clientId: r.clientId, mode: r.mode, at: r.at, override: r.override, token: r.token })) },
    });
    // 受け付けられなかった記録（QRが不正・時刻が合わない）は送り直しても同じなので、端末から消す
    for (const id of [...res.accepted, ...res.rejected.map((r) => r.clientId)]) await tx("queue", "readwrite", (s) => s.delete(id));
    sent += res.accepted.length;
    rejected += res.rejected.length;
  }
  return { sent, rejected, left: (await listQueue()).length };
}

// ---- 最後に表示した職員と行事（通信できないときに画面を出すため） ----

export const saveMeta = (key: string, value: unknown) => tx("meta", "readwrite", (s) => s.put({ key, value } satisfies Meta));
export async function loadMeta<T>(key: string): Promise<T | null> {
  const m = await tx<Meta | undefined>("meta", "readonly", (s) => s.get(key) as IDBRequest<Meta | undefined>);
  return (m?.value as T) ?? null;
}

/** ログアウトのとき：判定用データと行事の一覧を消す（送っていない記録は消さない） */
export async function clearOfflineData(): Promise<void> {
  if (!("indexedDB" in window)) return;
  await tx("packages", "readwrite", (s) => s.clear());
  await tx("meta", "readwrite", (s) => s.clear());
}
