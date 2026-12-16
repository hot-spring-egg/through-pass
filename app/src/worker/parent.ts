import { Hono } from "hono";
import { createMiddleware } from "hono/factory";
import { sha256Hex } from "../shared/b64";
import { familyWindows } from "../shared/judge";
import { childLabel, sortChildren } from "../shared/labels";
import { jstNow, jstStamp, schoolYearOf } from "../shared/time";
import { API_AUTH_SCHEME, API_MAX_SKEW_SEC, apiMessage, isPublicP256Jwk, verifyMessage } from "../shared/token";
import { fail, nowIso, readJson, type AppEnv } from "./common";
import { eventTimeSlots, familyChildren, familyRsvp, type EventRow } from "./family";
import { loadProcedure } from "./renewal";
import type { ChildLabel } from "../shared/labels";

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
  // 事前申込のある行事は早めに案内できるよう、少し先まで出す
  const until = new Date(Date.now() + 90 * 86400_000 + 9 * 3600_000).toISOString().slice(0, 10);
  const { results: events } = await db
    .prepare("SELECT * FROM events WHERE status = 'published' AND date >= ? AND date <= ? ORDER BY date, name")
    .bind(now.date, until)
    .all<EventRow>();
  const slotsByEvent = await eventTimeSlots(db, events.map((e) => e.id));
  const { results: answers } = await db
    .prepare("SELECT event_id, attending, people FROM rsvps WHERE family_id = ?")
    .bind(slot.family_id)
    .all<{ event_id: string; attending: number; people: number | null }>();
  const answerOf = new Map(answers.map((a) => [a.event_id, a]));
  const stamp = jstStamp(now);
  const list = [];
  for (const e of events) {
    // 今日以外の行事は、時刻の判定を使わず時間枠だけ表示する
    const windows = familyWindows(children, slotsByEvent.get(e.id) ?? [], e.date === now.date ? now.minutes : -1);
    if (windows.length === 0) continue; // 対象外
    const showQr = e.date === now.date && windows.some((w) => w.state === "open" || w.state === "late");
    let rsvp = null;
    if (e.requires_rsvp === 1 && e.rsvp_deadline) {
      const a = answerOf.get(e.id);
      rsvp = {
        deadline: e.rsvp_deadline,
        open: stamp < e.rsvp_deadline,
        maxPeople: e.max_per_family ?? 6,
        attending: a ? a.attending === 1 : null,
        people: a?.people ?? null,
      };
    }
    list.push({ id: e.id, name: e.name, date: e.date, today: e.date === now.date, showQr, windows, rsvp });
  }
  return c.json({
    school: c.env.SCHOOL_NAME,
    slotId: slot.id,
    slotNo: slot.slot_no,
    children: sortChildren(children).map(childLabel),
    events: list,
    procedure: await procedureFor(db, slot.family_id, children, now.date),
    serverTime: Math.floor(Date.now() / 1000),
  });
});

/** 事前申込（参加する／しない）。家族ごとに1件で、締切までは家族のどのスマホからでも変更できる */
parent.post("/rsvp", deviceAuth, async (c) => {
  const slot = c.get("slot");
  const body = c.get("body");
  const db = c.env.DB;
  if (typeof body.eventId !== "string" || typeof body.attending !== "boolean") fail(400, "bad_request", "eventId と attending が必要です");
  const e = await db.prepare("SELECT * FROM events WHERE id = ?").bind(body.eventId).first<EventRow>();
  if (!e || e.status !== "published" || e.requires_rsvp !== 1 || !e.rsvp_deadline) fail(404, "not_found", "申込を受け付けている行事が見つかりません");
  const now = jstNow();
  if (jstStamp(now) >= e.rsvp_deadline) fail(409, "rsvp_closed", "申込の締切を過ぎています。変更が必要な場合は学校に連絡してください");
  const children = await familyChildren(db, slot.family_id, schoolYearOf(e.date));
  const windows = familyWindows(children, (await eventTimeSlots(db, [e.id])).get(e.id) ?? [], -1);
  if (windows.length === 0) fail(403, "not_target", "この行事の対象ではありません");
  let people: number | null = null;
  if (body.attending) {
    const max = e.max_per_family ?? 6;
    people = Number(body.people ?? 1);
    if (!Number.isInteger(people) || people < 1 || people > max) fail(400, "bad_people", `人数は1〜${max}人で選んでください`);
  }
  await db
    .prepare(
      `INSERT INTO rsvps (event_id, family_id, attending, people, updated_at, updated_by_slot) VALUES (?, ?, ?, ?, ?, ?)
       ON CONFLICT (event_id, family_id) DO UPDATE SET attending = excluded.attending, people = excluded.people,
         updated_at = excluded.updated_at, updated_by_slot = excluded.updated_by_slot`,
    )
    .bind(e.id, slot.family_id, body.attending ? 1 : 0, people, nowIso(), slot.id)
    .run();
  return c.json({ ok: true, rsvp: await familyRsvp(db, e.id, slot.family_id) });
});

// ---------------------------------------------------------------- 年度初めの手続き（設計書 12.6）

/** この家族の手続きの状態。手続き期間外（家族の学年の開始日より前、または締切後）は null */
async function procedureFor(db: D1Database, familyId: string, children: ChildLabel[], today: string) {
  if (children.length === 0) return null;
  const year = schoolYearOf(today);
  const p = await loadProcedure(db, year);
  if (!p || today > p.deadline) return null;
  const starts = children.map((c) => p.startDates[String(c.grade)]).filter(Boolean).sort();
  if (starts.length === 0 || today < starts[0]) return null;
  const st = await db
    .prepare("SELECT done_at, sibling_later FROM procedure_status WHERE school_year = ? AND family_id = ?")
    .bind(year, familyId)
    .first<{ done_at: string | null; sibling_later: number }>();
  const firstGradeStart = p.startDates["1"];
  return {
    year,
    deadline: p.deadline,
    done: !!st?.done_at,
    siblingLater: st?.sibling_later === 1,
    firstGradeStart,
    // 入学式より前に開いた2〜6年の家族は、新1年生の兄弟姉妹を「入学式の後に追加する」を選べる
    canDefer: today < firstGradeStart && !children.some((c) => c.grade === 1),
  };
}

/** 手続きの完了（done）、または「入学式の後に追加する」（later） */
parent.post("/procedure", deviceAuth, async (c) => {
  const slot = c.get("slot");
  const body = c.get("body");
  const db = c.env.DB;
  const today = jstNow().date;
  const children = await familyChildren(db, slot.family_id, schoolYearOf(today));
  const p = await procedureFor(db, slot.family_id, children, today);
  if (!p) fail(409, "no_procedure", "いまは年度初めの手続きの期間ではありません");
  if (body.action !== "done" && body.action !== "later") fail(400, "bad_request", "action が正しくありません");
  if (body.action === "later" && !p.canDefer) fail(409, "cannot_defer", "入学式の日を過ぎているため、いま兄弟姉妹のカードを読み取ってください");
  const done = body.action === "done";
  await db
    .prepare(
      `INSERT INTO procedure_status (school_year, family_id, done_at, sibling_later, updated_at, updated_by_slot) VALUES (?, ?, ?, ?, ?, ?)
       ON CONFLICT (school_year, family_id) DO UPDATE SET done_at = excluded.done_at, sibling_later = excluded.sibling_later,
         updated_at = excluded.updated_at, updated_by_slot = excluded.updated_by_slot`,
    )
    .bind(p.year, slot.family_id, done ? nowIso() : null, done ? 0 : 1, nowIso(), slot.id)
    .run();
  return c.json({ ok: true, procedure: await procedureFor(db, slot.family_id, children, today) });
});
