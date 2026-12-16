import { eventFromJson, type EventConfig } from "../../shared/event";
import type { EntryRecord } from "../../shared/judge";
import { keyFingerprint, verifyPayload } from "../../shared/crypto";
import { deleteWhere, openDb, request } from "./idb";
import { setStoredSchoolKey, storedSchoolKey } from "./school-key";

// 受付の端末の中だけに置くデータ：読み込んだ行事の設定と、入退校の記録

export type LoadedEvent = { id: string; config: EventConfig; loadedAt: string; exportedAt: string | null; exportedCount: number };

const db = () =>
  openDb("through-pass-reception-local", 1, [
    { name: "events", keyPath: "id" },
    { name: "records", keyPath: "id", indexes: ["eventId"] },
  ]);

export class NeedsKeyTrust extends Error {
  constructor(
    public fingerprint: string,
    public token: string,
  ) {
    super("学校の鍵の登録が必要です");
  }
}

/**
 * 行事設定（QRやファイルの文字列）を確かめて読み込む。
 * まだ学校の鍵を登録していない端末では NeedsKeyTrust を投げる（確認番号を見比べてから trustKey: true で呼び直す）。
 */
export async function loadEventToken(
  token: string,
  opts: { trustKey?: boolean } = {},
): Promise<{ event: LoadedEvent; status: "new" | "updated" | "same" | "older" }> {
  const verified = await verifyPayload(token);
  if (!verified) throw new Error("学校の行事設定ではありません（または内容が書き換えられています）。");
  const stored = storedSchoolKey();
  if (!stored) {
    if (!opts.trustKey) throw new NeedsKeyTrust(await keyFingerprint(verified.publicKey), token);
    setStoredSchoolKey(verified.publicKey);
  } else if (stored !== verified.publicKey) {
    throw new Error(
      `この端末に登録した学校の鍵（確認番号 ${await keyFingerprint(stored)}）と違う鍵で作った設定です（確認番号 ${await keyFingerprint(verified.publicKey)}）。読み込めません。`,
    );
  }
  const config = eventFromJson(verified.json);
  if (!config) throw new Error("行事設定の形が正しくありません。管理画面で作り直してください。");
  const conn = await db();
  const old = await request(conn, "events", "readonly", (s) => s.get(config.id) as IDBRequest<LoadedEvent | undefined>);
  if (old && old.config.madeAt > config.madeAt) return { event: old, status: "older" };
  if (old && old.config.madeAt === config.madeAt) return { event: old, status: "same" };
  const event: LoadedEvent = { id: config.id, config, loadedAt: new Date().toISOString(), exportedAt: old?.exportedAt ?? null, exportedCount: old?.exportedCount ?? 0 };
  await request(conn, "events", "readwrite", (s) => s.put(event));
  return { event, status: old ? "updated" : "new" };
}

export async function listEvents(): Promise<LoadedEvent[]> {
  const all = await request(await db(), "events", "readonly", (s) => s.getAll() as IDBRequest<LoadedEvent[]>);
  return all.sort((a, b) => b.config.date.localeCompare(a.config.date));
}

export async function eventRecords(eventId: string): Promise<EntryRecord[]> {
  const all = await request(await db(), "records", "readonly", (s) => s.index("eventId").getAll(eventId) as IDBRequest<EntryRecord[]>);
  return all.sort((a, b) => a.at.localeCompare(b.at));
}

export async function addRecord(r: EntryRecord): Promise<void> {
  await request(await db(), "records", "readwrite", (s) => s.put(r));
}

export async function markExported(eventId: string, count: number): Promise<void> {
  const conn = await db();
  const e = await request(conn, "events", "readonly", (s) => s.get(eventId) as IDBRequest<LoadedEvent | undefined>);
  if (e) await request(conn, "events", "readwrite", (s) => s.put({ ...e, exportedAt: new Date().toISOString(), exportedCount: count }));
}

/** 行事の設定と、その行事の記録をこの端末から消す */
export async function deleteEvent(eventId: string): Promise<void> {
  const conn = await db();
  await deleteWhere(conn, "records", "eventId", eventId);
  await request(conn, "events", "readwrite", (s) => s.delete(eventId));
}

const DEVICE_KEY = "through-pass:device-label";
export function deviceLabel(): string {
  return localStorage.getItem(DEVICE_KEY) || "受付1";
}
export function setDeviceLabel(label: string) {
  localStorage.setItem(DEVICE_KEY, label.trim().slice(0, 20) || "受付1");
}
