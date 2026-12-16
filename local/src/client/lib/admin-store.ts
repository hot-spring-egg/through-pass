import type { Revocation, TimeWindow } from "../../shared/event";
import type { EntryRecord } from "../../shared/judge";
import type { KeyFile } from "../../shared/keyfile";
import { MAX_NUMBER } from "../../school";
import { openDb, putMany, request, deleteWhere } from "./idb";

// 管理用パソコンの中だけに置くデータ（学校の鍵ファイル・行事・無効にしたカード・取り込んだ記録）

export type AdminEvent = {
  id: string;
  name: string;
  date: string;
  maxPerChild: number | null;
  allowReentry: boolean;
  windows: TimeWindow[];
  updatedAt: string;
};

export type AdminRevocation = Revocation & { id: string; note: string; createdAt: string };

export type Settings = {
  /** カードに印刷する学校名（任意。このパソコンにだけ保存し、アプリのコードには入れない） */
  schoolName: string;
  /** 保護者のアプリのアドレス（校務用パソコンに保存したファイルで使うとき。例：https://example.github.io/through-pass/） */
  appUrl: string;
  /** 「3-1」→ 人数（印刷する出席番号の最後） */
  classCounts: Record<string, number>;
  retentionYears: number;
};

export const DEFAULT_SETTINGS: Settings = { schoolName: "", appUrl: "", classCounts: {}, retentionYears: 1 };

const db = () =>
  openDb("through-pass-admin-local", 1, [
    { name: "kv" },
    { name: "records", keyPath: "id", indexes: ["eventId"] },
  ]);

async function getKv<T>(key: string): Promise<T | undefined> {
  return request(await db(), "kv", "readonly", (s) => s.get(key) as IDBRequest<T | undefined>);
}
async function setKv(key: string, value: unknown): Promise<void> {
  await request(await db(), "kv", "readwrite", (s) => s.put(value, key));
}

export const loadKeyFile = () => getKv<KeyFile>("keyfile");
export const saveKeyFile = (f: KeyFile) => setKv("keyfile", f);
export const removeKeyFile = async () => request(await db(), "kv", "readwrite", (s) => s.delete("keyfile"));

export async function loadSettings(): Promise<Settings> {
  return { ...DEFAULT_SETTINGS, ...((await getKv<Settings>("settings")) ?? {}) };
}
export const saveSettings = (s: Settings) => setKv("settings", s);

export function classCount(s: Settings, grade: number, cls: number): number {
  return s.classCounts[`${grade}-${cls}`] ?? MAX_NUMBER;
}

export async function loadEvents(): Promise<AdminEvent[]> {
  return ((await getKv<AdminEvent[]>("events")) ?? []).sort((a, b) => b.date.localeCompare(a.date));
}
export const saveEvents = (list: AdminEvent[]) => setKv("events", list);

export async function loadRevocations(): Promise<AdminRevocation[]> {
  return (await getKv<AdminRevocation[]>("revocations")) ?? [];
}
export const saveRevocations = (list: AdminRevocation[]) => setKv("revocations", list);

export async function addRevocations(list: AdminRevocation[]): Promise<void> {
  await saveRevocations([...(await loadRevocations()), ...list]);
}

// ---- 取り込んだ入校記録

export async function allRecords(): Promise<EntryRecord[]> {
  return request(await db(), "records", "readonly", (s) => s.getAll() as IDBRequest<EntryRecord[]>);
}

/** 同じ記録（記録ID）は1回だけ取り込む。新しく増えた件数を返す */
export async function importRecords(list: EntryRecord[]): Promise<number> {
  const conn = await db();
  const have = new Set((await request(conn, "records", "readonly", (s) => s.getAllKeys())) as string[]);
  const fresh = list.filter((r) => !have.has(r.id));
  await putMany(conn, "records", fresh);
  return new Set(fresh.map((r) => r.id)).size;
}

export async function deleteEventRecords(eventId: string): Promise<void> {
  await deleteWhere(await db(), "records", "eventId", eventId);
}

/** 保存期間を過ぎた記録を消す（cutoff より前の日の記録）。消した件数を返す */
export async function purgeRecordsBefore(cutoffIso: string): Promise<number> {
  const conn = await db();
  const old = (await allRecords()).filter((r) => r.at < cutoffIso);
  for (const r of old) await request(conn, "records", "readwrite", (s) => s.delete(r.id));
  return old.length;
}

// ---- バックアップ（学校の鍵ファイルは含めない。鍵は別に保管する）

export type Backup = {
  type: "through-pass-admin-backup";
  version: 1;
  exportedAt: string;
  settings: Settings;
  events: AdminEvent[];
  revocations: AdminRevocation[];
  records: EntryRecord[];
};

export async function makeBackup(): Promise<Backup> {
  return {
    type: "through-pass-admin-backup",
    version: 1,
    exportedAt: new Date().toISOString(),
    settings: await loadSettings(),
    events: await loadEvents(),
    revocations: await loadRevocations(),
    records: await allRecords(),
  };
}

export async function restoreBackup(text: string): Promise<Backup> {
  const b = JSON.parse(text) as Backup;
  if (b?.type !== "through-pass-admin-backup" || b.version !== 1 || !Array.isArray(b.events) || !Array.isArray(b.revocations) || !Array.isArray(b.records))
    throw new Error("管理データのバックアップファイルではありません");
  await saveSettings({ ...DEFAULT_SETTINGS, ...b.settings });
  await saveEvents(b.events);
  await saveRevocations(b.revocations);
  await importRecords(b.records);
  return b;
}
