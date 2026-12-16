import { Hono } from "hono";
import { randomId } from "../shared/b64";
import { resolveTimeSlot } from "../shared/judge";
import { childLabel, sortChildren, type ChildLabel } from "../shared/labels";
import { jstNow, schoolYearOf } from "../shared/time";
import { audit, fail, nowIso, readJson, type AppEnv } from "./common";
import { eventTimeSlots, type EventRow } from "./family";
import { record } from "./scan";
import { requireFresh } from "./staff-auth";

// 例外運用（設計書 9章）
// ・スマホを使えない家庭：行事・家族枠ごとの「紙のQR」（入場は1回だけ）。秘密の値は管理者のブラウザで作り、サーバーにはハッシュだけを送る
// ・当日スマホの電池が切れた：職員が番号で家族を探し、紙の名簿と照らし合わせて手動で記録する

export const exceptionsAdmin = new Hono<AppEnv>();

async function loadEvent(db: D1Database, id: string): Promise<EventRow> {
  const e = await db.prepare("SELECT * FROM events WHERE id = ?").bind(id).first<EventRow>();
  if (!e) fail(404, "not_found", "行事が見つかりません");
  return e;
}

/** 家族枠と、その家族の今年度の児童（行事の年度） */
async function slotFamily(db: D1Database, slotId: unknown, year: number) {
  if (typeof slotId !== "string") fail(400, "bad_request", "家族枠を選んでください");
  const slot = await db
    .prepare("SELECT id, family_id, slot_no, status FROM guardian_slots WHERE id = ?")
    .bind(slotId)
    .first<{ id: string; family_id: string; slot_no: number; status: "unregistered" | "active" | "disabled" }>();
  if (!slot) fail(404, "not_found", "家族枠が見つかりません");
  const { results: kids } = await db
    .prepare("SELECT grade, class, number FROM children WHERE family_id = ? AND school_year = ?")
    .bind(slot.family_id, year)
    .all<ChildLabel>();
  if (kids.length === 0) fail(404, "not_found", "この行事の年度の児童がいない家族です");
  return { slot, label: sortChildren(kids).map(childLabel).join("・") };
}

/** 番号で家族を探す（手動の記録・紙のQRの発行のため） */
exceptionsAdmin.get("/events/:id/family", async (c) => {
  const db = c.env.DB;
  const event = await loadEvent(db, c.req.param("id"));
  const year = schoolYearOf(event.date);
  const grade = Number(c.req.query("grade"));
  const klass = (c.req.query("class") ?? "").trim();
  const number = Number(c.req.query("number"));
  if (!Number.isInteger(grade) || !klass || !Number.isInteger(number)) fail(400, "bad_request", "年・組・番号を入力してください");
  const child = await db
    .prepare("SELECT family_id FROM children WHERE school_year = ? AND grade = ? AND class = ? AND number = ?")
    .bind(year, grade, klass, number)
    .first<{ family_id: string }>();
  if (!child) fail(404, "not_found", `${grade}年${klass}組${number}番 の児童は見つかりません（${year}年度）`);
  const fid = child.family_id;
  const [kids, fam, slots, entries, papers, timeSlots] = await Promise.all([
    db.prepare("SELECT grade, class, number FROM children WHERE family_id = ? AND school_year = ?").bind(fid, year).all<ChildLabel>(),
    db.prepare("SELECT needs_check FROM families WHERE id = ?").bind(fid).first<{ needs_check: number }>(),
    db.prepare("SELECT id, slot_no, status FROM guardian_slots WHERE family_id = ? ORDER BY slot_no").bind(fid).all<{ id: string; slot_no: number; status: string }>(),
    db.prepare("SELECT slot_id, entered_at, exited_at FROM entries WHERE event_id = ? AND family_id = ? ORDER BY entered_at, id")
      .bind(event.id, fid)
      .all<{ slot_id: string; entered_at: string; exited_at: string | null }>(),
    db.prepare("SELECT slot_id, created_at, used_at FROM paper_passes WHERE event_id = ? AND family_id = ?")
      .bind(event.id, fid)
      .all<{ slot_id: string; created_at: string; used_at: string | null }>(),
    eventTimeSlots(db, [event.id]),
  ]);
  const ts = timeSlots.get(event.id) ?? [];
  return c.json({
    children: sortChildren(kids.results).map(childLabel),
    needsCheck: fam?.needs_check === 1,
    targeted: kids.results.some((k) => resolveTimeSlot(k, ts)),
    canRecord: event.status === "published" && event.date === jstNow().date,
    slots: slots.results.map((s) => {
      const mine = entries.results.filter((e) => e.slot_id === s.id);
      const open = mine.find((e) => e.exited_at === null);
      const paper = papers.results.find((p) => p.slot_id === s.id);
      return {
        slotId: s.id,
        slotNo: s.slot_no,
        status: s.status,
        insideSince: open?.entered_at ?? null,
        entries: mine.length,
        paper: paper ? { createdAt: paper.created_at, usedAt: paper.used_at } : null,
      };
    }),
  });
});

/** 紙のQRを発行する（同じ行事・同じ枠の未使用の紙は無効にする） */
exceptionsAdmin.post("/events/:id/paper", requireFresh, async (c) => {
  const db = c.env.DB;
  const event = await loadEvent(db, c.req.param("id"));
  if (event.status === "closed" || event.date < jstNow().date) fail(400, "event_over", "終わった行事の紙のQRは発行できません");
  const body = await readJson<{ slotId?: unknown; secretHash?: unknown }>(c);
  if (typeof body.secretHash !== "string" || !/^[0-9a-f]{64}$/.test(body.secretHash)) fail(400, "bad_request", "secretHash が正しくありません");
  const { slot, label } = await slotFamily(db, body.slotId, schoolYearOf(event.date));
  if (slot.status === "disabled") fail(400, "slot_disabled", "無効にした家族枠には発行できません");
  const id = randomId("pp_");
  const staff = c.get("staff");
  await db.batch([
    db.prepare("DELETE FROM paper_passes WHERE event_id = ? AND slot_id = ? AND used_at IS NULL").bind(event.id, slot.id),
    db.prepare("INSERT INTO paper_passes (id, event_id, slot_id, family_id, secret_hash, created_at, created_by) VALUES (?, ?, ?, ?, ?, ?, ?)")
      .bind(id, event.id, slot.id, slot.family_id, body.secretHash, nowIso(), staff.id),
  ]);
  await audit(c, "paper.issue", { event: event.name, label, slotNo: slot.slot_no });
  return c.json({ paperId: id, label, slotNo: slot.slot_no, eventName: event.name, date: event.date });
});

/** 発行した紙のQRの一覧（番号と使用状況だけ） */
exceptionsAdmin.get("/events/:id/papers", async (c) => {
  const db = c.env.DB;
  const event = await loadEvent(db, c.req.param("id"));
  const year = schoolYearOf(event.date);
  const { results } = await db
    .prepare(
      `SELECT pp.created_at, pp.used_at, s.slot_no,
              (SELECT group_concat(grade || '年' || class || '組 ' || number || '番', '・') FROM children ch WHERE ch.family_id = pp.family_id AND ch.school_year = ?) AS label
         FROM paper_passes pp JOIN guardian_slots s ON s.id = pp.slot_id WHERE pp.event_id = ? ORDER BY pp.created_at`,
    )
    .bind(year, event.id)
    .all<{ created_at: string; used_at: string | null; slot_no: number; label: string | null }>();
  return c.json({ papers: results.map((r) => ({ label: r.label ?? "", slotNo: r.slot_no, createdAt: r.created_at, usedAt: r.used_at })) });
});

/** 手動で入場・退場を記録する（今日の公開中の行事だけ。職員の判断として記録する） */
exceptionsAdmin.post("/events/:id/manual", async (c) => {
  const db = c.env.DB;
  const event = await loadEvent(db, c.req.param("id"));
  if (event.status !== "published" || event.date !== jstNow().date) fail(400, "not_today", "今日の公開中の行事だけ記録できます");
  const body = await readJson<{ slotId?: unknown; mode?: unknown }>(c);
  const mode = body.mode === "exit" ? "exit" : "entry";
  const { slot, label } = await slotFamily(db, body.slotId, schoolYearOf(event.date));
  if (slot.status === "disabled") fail(400, "slot_disabled", "無効にした家族枠です");
  const recorded = await record(c, mode, event.id, slot.id, slot.family_id, { override: true, method: "manual" });
  if (!recorded) fail(409, "no_entry", "入場の記録がありません");
  await audit(c, "entry.manual", { event: event.name, label, slotNo: slot.slot_no, mode });
  return c.json({ ok: true });
});
