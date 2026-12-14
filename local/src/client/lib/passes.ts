import { certId, importCardKey, parseCert, type CardInfo, type CardSecret } from "../../shared/crypto";
import { cardStatus } from "../../shared/judge";
import { jstNow } from "../../shared/time";
import { openDb, request } from "./idb";

// 保護者のスマホに保存する来校パス（カードから取り込んだ鍵は取り出し不可）

export type StoredPass = CardInfo & { id: string; certB64: string; key: CryptoKey; addedAt: string };

const db = () => openDb("through-pass-local", 1, [{ name: "passes", keyPath: "id" }]);

export async function listPasses(): Promise<StoredPass[]> {
  const all = await request(await db(), "passes", "readonly", (s) => s.getAll() as IDBRequest<StoredPass[]>);
  return all.sort((a, b) => b.year - a.year || a.grade - b.grade || a.class - b.class || a.number - b.number || a.slot - b.slot);
}

export async function removePass(id: string): Promise<void> {
  await request(await db(), "passes", "readwrite", (s) => s.delete(id));
}

/**
 * カードを保存する。同じ子・同じ保護者番号の古いカードは置き換える。
 * 学校の署名は受付で確かめる（保護者のアプリには学校の公開鍵を入れないため、ここでは形だけを確かめる）。
 */
export async function addCard(card: CardSecret): Promise<{ pass: StoredPass; replaced: number }> {
  const cert = parseCert(card.cert);
  if (!cert) throw new Error("このカードは読み取れません。もう一度読み取ってください。");
  const st = cardStatus(cert.year, jstNow().date);
  if (st === "expired") throw new Error(`${cert.year}年度のカードで、期限が切れています。今年度のカードを読み取ってください。`);
  const key = await importCardKey(card);
  const pass: StoredPass = {
    id: await certId(card.cert),
    year: cert.year,
    grade: cert.grade,
    class: cert.class,
    number: cert.number,
    slot: cert.slot,
    issued: cert.issued,
    certB64: cert.b64,
    key,
    addedAt: new Date().toISOString(),
  };
  const conn = await db();
  const old = (await request(conn, "passes", "readonly", (s) => s.getAll() as IDBRequest<StoredPass[]>)).filter(
    (p) => p.id !== pass.id && p.year === pass.year && p.grade === pass.grade && p.class === pass.class && p.number === pass.number && p.slot === pass.slot && p.issued <= pass.issued,
  );
  for (const p of old) await request(conn, "passes", "readwrite", (s) => s.delete(p.id));
  await request(conn, "passes", "readwrite", (s) => s.put(pass));
  return { pass, replaced: old.length };
}
