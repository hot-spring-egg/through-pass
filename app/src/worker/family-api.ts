import { Hono } from "hono";
import { randomB64url, sha256Hex } from "../shared/b64";
import { childLabel, sortChildren } from "../shared/labels";
import { jstNow, schoolYearOf } from "../shared/time";
import { isPublicP256Jwk } from "../shared/token";
import { addMinutesIso, fail, nowIso, readJson } from "./common";
import { familyChildren } from "./family";
import { deviceAuth, normalizeCode, type ParentEnv, type SlotRow } from "./parent";

// 保護者が自分で行う手続き：家族枠の確認・解除、家族の追加、機種変更の引き継ぎ、兄弟姉妹の結びつけ
// （設計書 3章「機種変更の引き継ぎ」、12.4、12.5）

export const INVITE_TOKEN_MINUTES = 10;
export const TRANSFER_TOKEN_MINUTES = 5;
export const TRANSFER_INTERVAL_DAYS = 30;

export const familyApi = new Hono<ParentEnv>();

async function labelsOf(db: D1Database, familyId: string): Promise<string[]> {
  return sortChildren(await familyChildren(db, familyId, schoolYearOf(jstNow().date))).map(childLabel);
}

async function parentAudit(db: D1Database, slot: SlotRow, action: string, detail: Record<string, unknown> = {}) {
  const labels = await labelsOf(db, slot.family_id);
  await db
    .prepare("INSERT INTO audit_log (staff_id, staff_label, action, detail) VALUES (NULL, ?, ?, ?)")
    .bind(`保護者（${labels[0] ?? "—"} 家族${slot.slot_no}）`, action, JSON.stringify(detail))
    .run();
}

function publicKeyText(jwk: JsonWebKey): string {
  return JSON.stringify({ kty: "EC", crv: "P-256", x: jwk.x, y: jwk.y });
}

// ---------------------------------------------------------------- 家族枠の一覧・解除

familyApi.get("/family", deviceAuth, async (c) => {
  const slot = c.get("slot");
  const db = c.env.DB;
  const { results } = await db
    .prepare("SELECT id, slot_no, status, registered_at FROM guardian_slots WHERE family_id = ? AND slot_no <= 6 ORDER BY slot_no")
    .bind(slot.family_id)
    .all<{ id: string; slot_no: number; status: string; registered_at: string | null }>();
  const nextTransfer = slot.transferred_at ? new Date(Date.parse(slot.transferred_at) + TRANSFER_INTERVAL_DAYS * 86400_000).toISOString() : null;
  return c.json({
    slotNo: slot.slot_no,
    children: await labelsOf(db, slot.family_id),
    slots: results.map((r) => ({ slotNo: r.slot_no, status: r.status, registeredAt: r.registered_at, isMe: r.id === slot.id })),
    transferAvailableAt: nextTransfer && nextTransfer > nowIso() ? nextTransfer : null,
  });
});

familyApi.post("/family/slots/:no/release", deviceAuth, async (c) => {
  const slot = c.get("slot");
  const no = Number(c.req.param("no"));
  const db = c.env.DB;
  const r = await db
    .prepare(
      "UPDATE guardian_slots SET status = 'unregistered', public_key = NULL, registered_at = NULL WHERE family_id = ? AND slot_no = ? AND status = 'active'",
    )
    .bind(slot.family_id, no)
    .run();
  if (r.meta.changes !== 1) fail(404, "not_found", "解除できる家族枠がありません");
  await db.prepare("DELETE FROM push_subscriptions WHERE slot_id = (SELECT id FROM guardian_slots WHERE family_id = ? AND slot_no = ?)").bind(slot.family_id, no).run();
  await parentAudit(db, slot, "parent.slot_release", { slotNo: no });
  return c.json({ ok: true });
});

// ---------------------------------------------------------------- 家族の追加（招待QR）

familyApi.post("/family/invite", deviceAuth, async (c) => {
  const slot = c.get("slot");
  const db = c.env.DB;
  const free = await db
    .prepare("SELECT id, slot_no FROM guardian_slots WHERE family_id = ? AND status = 'unregistered' AND slot_no <= 6 ORDER BY slot_no LIMIT 1")
    .bind(slot.family_id)
    .first<{ id: string; slot_no: number }>();
  if (!free) fail(409, "no_free_slot", "空いている家族枠がありません。使っていない枠を解除してから追加してください");
  const token = randomB64url(24);
  const expiresAt = addMinutesIso(INVITE_TOKEN_MINUTES);
  await db.batch([
    db.prepare("UPDATE parent_tokens SET status = 'cancelled' WHERE slot_id = ? AND kind = 'invite' AND status = 'open'").bind(free.id),
    db.prepare("INSERT INTO parent_tokens (token_hash, kind, family_id, slot_id, created_by_slot, expires_at) VALUES (?, 'invite', ?, ?, ?, ?)")
      .bind(await sha256Hex(token), slot.family_id, free.id, slot.id, expiresAt),
  ]);
  await parentAudit(db, slot, "parent.invite", { slotNo: free.slot_no });
  return c.json({ url: `${new URL(c.req.url).origin}/join#i=${token}`, slotNo: free.slot_no, expiresAt });
});

/** 招待QRを読み取ったスマホを登録する（署名なし：新しいスマホにはまだ鍵がない） */
familyApi.post("/join/invite", async (c) => {
  const body = await readJson<{ token?: unknown; publicKey?: unknown }>(c);
  if (typeof body.token !== "string" || !isPublicP256Jwk(body.publicKey)) fail(400, "bad_request", "招待と端末の鍵が必要です");
  const db = c.env.DB;
  const hash = await sha256Hex(body.token);
  const t = await db
    .prepare("UPDATE parent_tokens SET status = 'done' WHERE token_hash = ? AND kind = 'invite' AND status = 'open' AND expires_at >= ? RETURNING slot_id, family_id")
    .bind(hash, nowIso())
    .first<{ slot_id: string; family_id: string }>();
  if (!t) fail(410, "invite_invalid", "この招待は使えません（期限切れ、または使用済み）。招待したご家族に、もう一度QRを出してもらってください");
  const now = nowIso();
  const r = await db
    .prepare("UPDATE guardian_slots SET public_key = ?, status = 'active', registered_at = ? WHERE id = ? AND status = 'unregistered'")
    .bind(publicKeyText(body.publicKey), now, t.slot_id)
    .run();
  if (r.meta.changes !== 1) fail(409, "slot_not_available", "この家族枠はすでに使われています");
  // 紙の登録コードが残っていれば使えなくする
  await db.prepare("UPDATE invite_codes SET expires_at = ? WHERE slot_id = ? AND used_at IS NULL").bind(now, t.slot_id).run();
  const s = await db.prepare("SELECT slot_no FROM guardian_slots WHERE id = ?").bind(t.slot_id).first<{ slot_no: number }>();
  return c.json({ slotId: t.slot_id, slotNo: s?.slot_no ?? 0, children: await labelsOf(db, t.family_id) });
});

// ---------------------------------------------------------------- 機種変更の引き継ぎ

familyApi.post("/family/transfer/start", deviceAuth, async (c) => {
  const slot = c.get("slot");
  if (slot.transferred_at && Date.now() - Date.parse(slot.transferred_at) < TRANSFER_INTERVAL_DAYS * 86400_000) {
    fail(429, "transfer_too_soon", `引き継ぎは${TRANSFER_INTERVAL_DAYS}日に1回までです。急ぎの場合は学校に連絡してください`);
  }
  const db = c.env.DB;
  const token = randomB64url(24);
  const expiresAt = addMinutesIso(TRANSFER_TOKEN_MINUTES);
  await db.batch([
    db.prepare("UPDATE parent_tokens SET status = 'cancelled' WHERE slot_id = ? AND kind = 'transfer' AND status IN ('open', 'requested')").bind(slot.id),
    db.prepare("INSERT INTO parent_tokens (token_hash, kind, family_id, slot_id, created_by_slot, expires_at) VALUES (?, 'transfer', ?, ?, ?, ?)")
      .bind(await sha256Hex(token), slot.family_id, slot.id, slot.id, expiresAt),
  ]);
  return c.json({ url: `${new URL(c.req.url).origin}/join#t=${token}`, expiresAt });
});

/** 新しいスマホが引き継ぎを申請する（承認は古いスマホで行う） */
familyApi.post("/join/transfer", async (c) => {
  const body = await readJson<{ token?: unknown; publicKey?: unknown }>(c);
  if (typeof body.token !== "string" || !isPublicP256Jwk(body.publicKey)) fail(400, "bad_request", "引き継ぎのQRと端末の鍵が必要です");
  const t = await c.env.DB
    .prepare(
      "UPDATE parent_tokens SET status = 'requested', new_public_key = ? WHERE token_hash = ? AND kind = 'transfer' AND status = 'open' AND expires_at >= ? RETURNING slot_id",
    )
    .bind(publicKeyText(body.publicKey), await sha256Hex(body.token), nowIso())
    .first<{ slot_id: string }>();
  if (!t) fail(410, "transfer_invalid", "この引き継ぎのQRは使えません（期限切れ、または使用済み）。古いスマホで、もう一度QRを出してください");
  return c.json({ ok: true });
});

/** 新しいスマホが、承認されたかを確認する */
familyApi.post("/join/transfer/status", async (c) => {
  const body = await readJson<{ token?: unknown }>(c);
  if (typeof body.token !== "string") fail(400, "bad_request", "引き継ぎのQRが必要です");
  const db = c.env.DB;
  const t = await db
    .prepare("SELECT status, slot_id, family_id, expires_at FROM parent_tokens WHERE token_hash = ? AND kind = 'transfer'")
    .bind(await sha256Hex(body.token))
    .first<{ status: string; slot_id: string; family_id: string; expires_at: string }>();
  if (!t || t.status === "cancelled" || (t.status !== "done" && t.expires_at < nowIso())) return c.json({ status: "cancelled" });
  if (t.status !== "done") return c.json({ status: "waiting" });
  const s = await db.prepare("SELECT slot_no FROM guardian_slots WHERE id = ?").bind(t.slot_id).first<{ slot_no: number }>();
  return c.json({ status: "done", slotId: t.slot_id, slotNo: s?.slot_no ?? 0, children: await labelsOf(db, t.family_id) });
});

/** 古いスマホで、申請の有無を確認する */
familyApi.get("/family/transfer", deviceAuth, async (c) => {
  const slot = c.get("slot");
  const t = await c.env.DB
    .prepare("SELECT status, expires_at FROM parent_tokens WHERE slot_id = ? AND kind = 'transfer' AND status IN ('open', 'requested') ORDER BY expires_at DESC LIMIT 1")
    .bind(slot.id)
    .first<{ status: string; expires_at: string }>();
  if (!t || t.expires_at < nowIso()) return c.json({ status: "none" });
  return c.json({ status: t.status, expiresAt: t.expires_at });
});

/** 古いスマホで承認する。新しい鍵が有効になり、古い鍵は同時に無効になる */
familyApi.post("/family/transfer/approve", deviceAuth, async (c) => {
  const slot = c.get("slot");
  const db = c.env.DB;
  const t = await db
    .prepare(
      "UPDATE parent_tokens SET status = 'done' WHERE slot_id = ? AND kind = 'transfer' AND status = 'requested' AND expires_at >= ? RETURNING new_public_key",
    )
    .bind(slot.id, nowIso())
    .first<{ new_public_key: string }>();
  if (!t) fail(410, "transfer_invalid", "引き継ぎの申請がないか、時間切れです");
  const now = nowIso();
  await db.batch([
    db.prepare("UPDATE guardian_slots SET public_key = ?, registered_at = ?, transferred_at = ? WHERE id = ?").bind(t.new_public_key, now, now, slot.id),
    // 通知の宛先は古いスマホのものなので消す（新しいスマホで改めて許可する）
    db.prepare("DELETE FROM push_subscriptions WHERE slot_id = ?").bind(slot.id),
  ]);
  await parentAudit(db, slot, "parent.transfer", { slotNo: slot.slot_no });
  return c.json({ ok: true });
});

familyApi.post("/family/transfer/cancel", deviceAuth, async (c) => {
  const slot = c.get("slot");
  await c.env.DB.prepare("UPDATE parent_tokens SET status = 'cancelled' WHERE slot_id = ? AND kind = 'transfer' AND status IN ('open', 'requested')").bind(slot.id).run();
  return c.json({ ok: true });
});

// ---------------------------------------------------------------- 兄弟姉妹の結びつけ

type LinkTarget = { familyId: string; children: string[]; activeSlots: { id: string; slot_no: number }[]; codeHash: string };

async function findLinkTarget(db: D1Database, slot: SlotRow, rawCode: unknown): Promise<LinkTarget> {
  if (typeof rawCode !== "string") fail(400, "bad_request", "登録コードが必要です");
  const code = normalizeCode(rawCode.includes("#") ? rawCode.split("#").pop()! : rawCode);
  if (code.length !== 12) fail(400, "bad_code", "登録コードは12文字です（ハイフンを除く）");
  const hash = await sha256Hex(code);
  const row = await db
    .prepare(
      `SELECT i.used_at, i.expires_at, s.family_id, s.status
         FROM invite_codes i JOIN guardian_slots s ON s.id = i.slot_id WHERE i.code_hash = ?`,
    )
    .bind(hash)
    .first<{ used_at: string | null; expires_at: string; family_id: string; status: string }>();
  if (!row) fail(404, "unknown_code", "登録コードが見つかりません。読み取った登録カードを確認してください");
  if (row.family_id === slot.family_id) fail(409, "same_family", "この登録カードは、すでに同じ家族です");
  if (row.used_at || row.status !== "unregistered") fail(409, "used_code", "このカードはすでに使われています。まだ使っていない別のカードを読み取ってください");
  if (row.expires_at < nowIso()) fail(410, "expired_code", "この登録カードは有効期限が切れています。学校に再発行を依頼してください");
  const { results: active } = await db
    .prepare("SELECT id, slot_no FROM guardian_slots WHERE family_id = ? AND status = 'active' ORDER BY slot_no")
    .bind(row.family_id)
    .all<{ id: string; slot_no: number }>();
  return { familyId: row.family_id, children: await labelsOf(db, row.family_id), activeSlots: active, codeHash: hash };
}

familyApi.post("/family/link/preview", deviceAuth, async (c) => {
  const slot = c.get("slot");
  const target = await findLinkTarget(c.env.DB, slot, c.get("body").code);
  return c.json({ mine: await labelsOf(c.env.DB, slot.family_id), theirs: target.children, movingDevices: target.activeSlots.length });
});

familyApi.post("/family/link", deviceAuth, async (c) => {
  const slot = c.get("slot");
  const db = c.env.DB;
  const target = await findLinkTarget(db, slot, c.get("body").code);
  const F1 = slot.family_id;
  const F2 = target.familyId;
  const { results: free } = await db
    .prepare("SELECT id, slot_no FROM guardian_slots WHERE family_id = ? AND status = 'unregistered' AND slot_no <= 6 ORDER BY slot_no")
    .bind(F1)
    .all<{ id: string; slot_no: number }>();
  if (target.activeSlots.length > free.length) {
    fail(409, "no_free_slot", `下のお子さんのカードで登録済みのスマホが${target.activeSlots.length}台あり、家族枠が足りません。先に使っていない枠を解除してください`);
  }
  // 先に登録コードを使用済みにする（同時に2回押されても1回だけ通す）
  const now = nowIso();
  const claim = await db.prepare("UPDATE invite_codes SET used_at = ? WHERE code_hash = ? AND used_at IS NULL").bind(now, target.codeHash).run();
  if (claim.meta.changes !== 1) fail(409, "used_code", "このカードはすでに使われています");

  const { results: kids } = await db.prepare("SELECT id FROM children WHERE family_id = ?").bind(F2).all<{ id: number }>();
  const stmts: D1PreparedStatement[] = [db.prepare("UPDATE children SET family_id = ? WHERE family_id = ?").bind(F1, F2)];
  target.activeSlots.forEach((s, i) => {
    const x = free[i];
    // 受け入れる側の空き枠 x を吸収される家族へ退避し、登録済みの枠 s をその番号で受け入れる
    stmts.push(
      db.prepare("UPDATE invite_codes SET expires_at = ? WHERE slot_id = ? AND used_at IS NULL").bind(now, x.id),
      db
        .prepare(
          "UPDATE guardian_slots SET family_id = ?1, slot_no = (SELECT MAX(100, COALESCE(MAX(slot_no), 0)) + 1 FROM guardian_slots WHERE family_id = ?1), status = 'disabled' WHERE id = ?2",
        )
        .bind(F2, x.id),
      db.prepare("UPDATE guardian_slots SET family_id = ?, slot_no = ? WHERE id = ?").bind(F1, x.slot_no, s.id),
    );
  });
  stmts.push(
    db.prepare("UPDATE invite_codes SET expires_at = ? WHERE used_at IS NULL AND slot_id IN (SELECT id FROM guardian_slots WHERE family_id = ?)").bind(now, F2),
    db.prepare("UPDATE guardian_slots SET status = 'disabled' WHERE family_id = ? AND status = 'unregistered'").bind(F2),
    db.prepare("UPDATE parent_tokens SET status = 'cancelled' WHERE family_id = ? AND status IN ('open', 'requested')").bind(F2),
    db.prepare("UPDATE families SET needs_check = MAX(needs_check, (SELECT needs_check FROM families WHERE id = ?)) WHERE id = ?").bind(F2, F1),
    // 事前申込：受け入れる側に回答がない行事だけ、下の子の家族の回答を引き継ぐ
    db
      .prepare(
        `INSERT OR IGNORE INTO rsvps (event_id, family_id, attending, people, updated_at, updated_by_slot)
           SELECT event_id, ?, attending, people, updated_at, updated_by_slot FROM rsvps WHERE family_id = ?`,
      )
      .bind(F1, F2),
    db.prepare("DELETE FROM rsvps WHERE family_id = ?").bind(F2),
    // 年度初めの手続き：受け入れる側の状態を使う（兄弟姉妹の両方の学級で同じ状態として数える）
    db
      .prepare(
        `INSERT OR IGNORE INTO procedure_status (school_year, family_id, done_at, sibling_later, updated_at, updated_by_slot)
           SELECT school_year, ?, NULL, 0, updated_at, updated_by_slot FROM procedure_status WHERE family_id = ?`,
      )
      .bind(F1, F2),
    db.prepare("DELETE FROM procedure_status WHERE family_id = ?").bind(F2),
    // 「入学式の後に追加する」を選んでいた家族は、兄弟姉妹を結びつけたので、その予定を消す（完了は「確認しました」で）
    db.prepare("UPDATE procedure_status SET sibling_later = 0 WHERE family_id = ?").bind(F1),
    db.prepare("INSERT INTO family_links (into_family_id, absorbed_family_id, child_ids, moved_slot_ids, linked_at, linked_by_slot) VALUES (?, ?, ?, ?, ?, ?)")
      .bind(F1, F2, JSON.stringify(kids.map((k) => k.id)), JSON.stringify(target.activeSlots.map((s) => s.id)), now, slot.id),
  );
  await db.batch(stmts);
  await parentAudit(db, slot, "parent.link_sibling", { added: target.children });
  return c.json({ ok: true, children: await labelsOf(db, F1) });
});
