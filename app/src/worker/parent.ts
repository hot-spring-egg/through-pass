import { Hono } from "hono";
import { createMiddleware } from "hono/factory";
import { sha256Hex } from "../shared/b64";
import { familyWindows } from "../shared/judge";
import { childLabel, sortChildren } from "../shared/labels";
import { jstNow, schoolYearOf } from "../shared/time";
import { API_AUTH_SCHEME, API_MAX_SKEW_SEC, apiMessage, isPublicP256Jwk, verifyMessage } from "../shared/token";
import { fail, nowIso, readJson, type AppEnv } from "./common";
import { eventTimeSlots, familyChildren, type EventRow } from "./family";

// 保護者アプリのAPI

export type SlotRow = { id: string; family_id: string; slot_no: number; public_key: string | null; status: string; needs_check: number; transferred_at: string | null };
export type ParentEnv = AppEnv & { Variables: AppEnv["Variables"] & { slot: SlotRow; body: Record<string, unknown> } };

export const parent = new Hono<ParentEnv>();

export function normalizeCode(code: string): string {
  return code.toUpperCase().replace(/[^0-9A-Z]/g, "");
}

/** 登録コードで端末を登録する */
parent.post("/join", async (c) => {
  const body = await readJson<{ code?: unknown; publicKey?: unknown }>(c);
  if (typeof body.code !== "string" || !isPublicP256Jwk(body.publicKey)) fail(400, "bad_request", "登録コードと端末の鍵が必要です");
  const code = normalizeCode(body.code);
  if (code.length !== 12) fail(400, "bad_code", "登録コードは12文字です（ハイフンを除く）");
  const hash = await sha256Hex(code);
  const db = c.env.DB;
  const row = await db
    .prepare(
      `SELECT i.code_hash, i.expires_at, i.used_at, s.id AS slot_id, s.status, s.family_id, s.slot_no
         FROM invite_codes i JOIN guardian_slots s ON s.id = i.slot_id WHERE i.code_hash = ?`,
    )
    .bind(hash)
    .first<{ code_hash: string; expires_at: string; used_at: string | null; slot_id: string; status: string; family_id: string; slot_no: number }>();
  if (!row) fail(404, "unknown_code", "登録コードが見つかりません。入力に間違いがないか確認してください");
  if (row.used_at) fail(409, "used_code", "この登録コードはすでに使われています。心当たりがない場合は学校に連絡してください");
  if (row.expires_at < nowIso()) fail(410, "expired_code", "登録コードの有効期限が切れています。学校に再発行を依頼してください");
  if (row.status !== "unregistered") fail(409, "slot_not_available", "この家族枠は登録できません。学校に連絡してください");

  const now = nowIso();
  const pk = JSON.stringify({ kty: "EC", crv: "P-256", x: body.publicKey.x, y: body.publicKey.y });
  const [used] = await db.batch([
    db.prepare("UPDATE invite_codes SET used_at = ? WHERE code_hash = ? AND used_at IS NULL").bind(now, hash),
    db
      .prepare("UPDATE guardian_slots SET public_key = ?, status = 'active', registered_at = ? WHERE id = ? AND status = 'unregistered'")
      .bind(pk, now, row.slot_id),
  ]);
  if (used.meta.changes !== 1) fail(409, "used_code", "この登録コードはすでに使われています");

  const children = await familyChildren(db, row.family_id, schoolYearOf(jstNow().date));
  return c.json({ slotId: row.slot_id, slotNo: row.slot_no, children: sortChildren(children).map(childLabel) });
});

/** 端末の鍵で署名されたリクエストだけを通す（本文も署名に含まれる） */
export const deviceAuth = createMiddleware<ParentEnv>(async (c, next) => {
  const auth = c.req.header("authorization") ?? "";
  const m = new RegExp(`^${API_AUTH_SCHEME} (s_[a-z0-9]{16})\\.(\\d+)\\.([A-Za-z0-9_-]+)$`).exec(auth);
  if (!m) fail(401, "unauthorized", "端末の認証が必要です");
  const [, slotId, tsStr, sig] = m;
  const ts = Number(tsStr);
  if (Math.abs(Date.now() / 1000 - ts) > API_MAX_SKEW_SEC) fail(401, "clock_skew", "スマホの時刻がずれています。時刻を自動設定にしてください");
  const slot = await c.env.DB
    .prepare(
      "SELECT s.id, s.family_id, s.slot_no, s.public_key, s.status, s.transferred_at, f.needs_check FROM guardian_slots s JOIN families f ON f.id = s.family_id WHERE s.id = ?",
    )
    .bind(slotId)
    .first<SlotRow>();
  if (!slot || !slot.public_key) fail(401, "unknown_device", "この端末は登録されていません");
  const path = new URL(c.req.url).pathname;
  const text = c.req.method === "GET" ? "" : await c.req.text();
  if (text.length > 10_000) fail(400, "bad_request", "リクエストが大きすぎます");
  const ok = await verifyMessage(JSON.parse(slot.public_key), apiMessage(c.req.method, path, ts, text ? await sha256Hex(text) : ""), sig);
  if (!ok) fail(401, "bad_signature", "端末の認証に失敗しました");
  if (slot.status !== "active") fail(403, "slot_disabled", "この端末は無効です。心当たりがない場合は学校に連絡してください");
  c.set("slot", slot);
  let body: Record<string, unknown> = {};
  if (text) {
    try {
      body = JSON.parse(text);
    } catch {
      fail(400, "bad_request", "JSON の形式が正しくありません");
    }
  }
  c.set("body", body);
  await next();
});

/** ホーム画面：家族の番号と、今日と今後の行事 */
parent.get("/me", deviceAuth, async (c) => {
  const slot = c.get("slot");
  const db = c.env.DB;
  const now = jstNow();
  const children = await familyChildren(db, slot.family_id, schoolYearOf(now.date));
  const until = new Date(Date.now() + 60 * 86400_000 + 9 * 3600_000).toISOString().slice(0, 10);
  const { results: events } = await db
    .prepare("SELECT * FROM events WHERE status = 'published' AND date >= ? AND date <= ? ORDER BY date, name")
    .bind(now.date, until)
    .all<EventRow>();
  const slotsByEvent = await eventTimeSlots(db, events.map((e) => e.id));
  const list = [];
  for (const e of events) {
    // 今日以外の行事は、時刻の判定を使わず時間枠だけ表示する
    const windows = familyWindows(children, slotsByEvent.get(e.id) ?? [], e.date === now.date ? now.minutes : -1);
    if (windows.length === 0) continue; // 対象外
    const showQr = e.date === now.date && windows.some((w) => w.state === "open" || w.state === "late");
    list.push({ id: e.id, name: e.name, date: e.date, today: e.date === now.date, showQr, windows });
  }
  return c.json({
    school: c.env.SCHOOL_NAME,
    slotId: slot.id,
    slotNo: slot.slot_no,
    children: sortChildren(children).map(childLabel),
    events: list,
    serverTime: Math.floor(Date.now() / 1000),
  });
});
