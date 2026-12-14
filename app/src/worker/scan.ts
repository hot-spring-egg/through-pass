import { Hono } from "hono";
import { randomId } from "../shared/b64";
import { judge, resolveTimeSlot, type JudgeResult } from "../shared/judge";
import { childLabel, sortChildren } from "../shared/labels";
import { jstNow, schoolYearOf, toMinutes } from "../shared/time";
import { TOKEN_MAX_AGE_SEC, parsePassToken, passMessage, verifyMessage } from "../shared/token";
import { addMinutesIso, fail, nowIso, readJson, type AppEnv, type Ctx } from "./common";
import { eventTimeSlots, familyChildren, familyEntries, familyRsvp, type EventRow } from "./family";
import { requireStaff } from "./staff-auth";

// 受付（設計書 5章）

export const scan = new Hono<AppEnv>();
scan.use("*", requireStaff(["sysadmin", "admin", "reception"]));

type ScanResponse = JudgeResult & { slotNo: number | null; pendingId: string | null; recorded: boolean };

function ng(code: string, message: string): ScanResponse {
  return { level: "ng", codes: [code], messages: [message], children: [], windows: [], slotNo: null, pendingId: null, recorded: false };
}

/** 今日の公開中の行事（受付画面で選ぶ） */
scan.get("/events", async (c) => {
  const today = jstNow().date;
  const { results } = await c.env.DB.prepare("SELECT id, name, date, exit_check FROM events WHERE status = 'published' AND date = ? ORDER BY name")
    .bind(today)
    .all<{ id: string; name: string; date: string; exit_check: number }>();
  return c.json({ today, events: results.map((e) => ({ id: e.id, name: e.name, date: e.date, exitCheck: e.exit_check === 1 })) });
});

/** QRを読み取って判定する */
scan.post("/", async (c) => {
  const body = await readJson<{ token?: unknown; eventId?: unknown; mode?: unknown }>(c);
  const mode = body.mode === "exit" ? "exit" : "entry";
  if (typeof body.eventId !== "string") fail(400, "bad_request", "行事を選んでください");
  if (typeof body.token !== "string") return c.json(ng("invalid", "無効なQRです"));
  const token = parsePassToken(body.token);
  if (!token) return c.json(ng("invalid", "無効なQRです"));
  if (token.eventId !== body.eventId) return c.json(ng("other_event", "別の行事のQRです"));

  const db = c.env.DB;
  const slot = await db
    .prepare("SELECT s.id, s.family_id, s.slot_no, s.public_key, s.status, f.needs_check FROM guardian_slots s JOIN families f ON f.id = s.family_id WHERE s.id = ?")
    .bind(token.slotId)
    .first<{ id: string; family_id: string; slot_no: number; public_key: string | null; status: "unregistered" | "active" | "disabled"; needs_check: number }>();
  // 1. 署名
  if (!slot || !slot.public_key || !(await verifyMessage(JSON.parse(slot.public_key), passMessage(token.slotId, token.eventId, token.ts), token.sig))) {
    return c.json(ng("invalid", "無効なQRです"));
  }
  // 2. 有効期間
  if (Math.abs(Date.now() / 1000 - token.ts) > TOKEN_MAX_AGE_SEC) return c.json(ng("expired", "QRの期限が切れています。画面を更新してもらってください"));

  const event = await db.prepare("SELECT * FROM events WHERE id = ?").bind(token.eventId).first<EventRow>();
  if (!event) return c.json(ng("invalid", "無効なQRです"));

  const now = jstNow();
  const [children, slotsMap, entries, rsvp] = await Promise.all([
    familyChildren(db, slot.family_id, schoolYearOf(event.date)),
    eventTimeSlots(db, [event.id]),
    familyEntries(db, event.id, slot.family_id),
    event.requires_rsvp === 1 ? familyRsvp(db, event.id, slot.family_id) : Promise.resolve(null),
  ]);
  const result = judge({
    mode,
    today: now.date,
    nowMinutes: now.minutes,
    slotId: slot.id,
    slotStatus: slot.status,
    needsCheck: slot.needs_check === 1,
    event: { date: event.date, status: event.status, maxPerFamily: event.max_per_family, allowReentry: event.allow_reentry === 1, requiresRsvp: event.requires_rsvp === 1 },
    timeSlots: slotsMap.get(event.id) ?? [],
    children,
    familyEntries: entries,
    rsvp,
  });

  const res: ScanResponse = { ...result, slotNo: slot.needs_check === 1 ? null : slot.slot_no, pendingId: null, recorded: false };
  const staff = c.get("staff");
  if (result.level === "ok") {
    await record(c, mode, event.id, slot.id, slot.family_id, false);
    res.recorded = true;
  } else if (result.level === "warn") {
    res.pendingId = randomId("p_");
    await db.batch([
      db.prepare("DELETE FROM scan_pending WHERE expires_at < ?").bind(nowIso()),
      db.prepare("INSERT INTO scan_pending (id, event_id, slot_id, family_id, mode, staff_id, expires_at) VALUES (?, ?, ?, ?, ?, ?, ?)")
        .bind(res.pendingId, event.id, slot.id, slot.family_id, mode, staff.id, addMinutesIso(2)),
    ]);
  }
  return c.json(res);
});

/** ⚠ の結果を、職員の判断で許可して記録する */
scan.post("/confirm", async (c) => {
  const body = await readJson<{ pendingId?: unknown }>(c);
  if (typeof body.pendingId !== "string") fail(400, "bad_request", "pendingId が必要です");
  const staff = c.get("staff");
  const p = await c.env.DB.prepare("DELETE FROM scan_pending WHERE id = ? AND staff_id = ? RETURNING event_id, slot_id, family_id, mode, expires_at")
    .bind(body.pendingId, staff.id)
    .first<{ event_id: string; slot_id: string; family_id: string; mode: "entry" | "exit"; expires_at: string }>();
  if (!p || p.expires_at < nowIso()) fail(410, "pending_expired", "時間切れです。もう一度読み取ってください");
  const recorded = await record(c, p.mode, p.event_id, p.slot_id, p.family_id, true);
  return c.json({ ok: true, recorded });
});

async function record(c: Ctx, mode: "entry" | "exit", eventId: string, slotId: string, familyId: string, override: boolean): Promise<boolean> {
  const db = c.env.DB;
  const staff = c.get("staff");
  const now = nowIso();
  if (mode === "exit") {
    const r = await db
      .prepare(
        `UPDATE entries SET exited_at = ? WHERE id = (
           SELECT id FROM entries WHERE event_id = ? AND slot_id = ? AND exited_at IS NULL ORDER BY id DESC LIMIT 1)`,
      )
      .bind(now, eventId, slotId)
      .run();
    return r.meta.changes === 1;
  }
  // 入場：すでに入場中の記録があれば閉じてから新しく記録する（職員判断で入場済みを許可した場合）
  await db.batch([
    db.prepare("UPDATE entries SET exited_at = ? WHERE event_id = ? AND slot_id = ? AND exited_at IS NULL").bind(now, eventId, slotId),
    db.prepare("INSERT INTO entries (event_id, slot_id, family_id, entered_at, override, staff_id) VALUES (?, ?, ?, ?, ?, ?)")
      .bind(eventId, slotId, familyId, now, override ? 1 : 0, staff.id),
  ]);
  return true;
}

/** 時間枠ごとの入場数・未退場数 */
scan.get("/events/:id/stats", async (c) => {
  return c.json(await eventStats(c.env.DB, c.req.param("id")));
});

export async function eventStats(db: D1Database, eventId: string) {
  const event = await db.prepare("SELECT * FROM events WHERE id = ?").bind(eventId).first<EventRow>();
  if (!event) fail(404, "not_found", "行事が見つかりません");
  const slots = (await eventTimeSlots(db, [eventId])).get(eventId) ?? [];
  const year = schoolYearOf(event.date);
  const { results: rows } = await db
    .prepare(
      `SELECT e.slot_id, e.family_id, e.entered_at, e.exited_at, g.slot_no
         FROM entries e JOIN guardian_slots g ON g.id = e.slot_id WHERE e.event_id = ? ORDER BY e.id`,
    )
    .bind(eventId)
    .all<{ slot_id: string; family_id: string; entered_at: string; exited_at: string | null; slot_no: number }>();
  const familyIds = [...new Set(rows.map((r) => r.family_id))];
  const kids = new Map<string, { grade: number; class: string; number: number }[]>();
  for (let i = 0; i < familyIds.length; i += 90) {
    const chunk = familyIds.slice(i, i + 90);
    const { results } = await db
      .prepare(`SELECT family_id, grade, class, number FROM children WHERE school_year = ? AND family_id IN (${chunk.map(() => "?").join(",")})`)
      .bind(year, ...chunk)
      .all<{ family_id: string; grade: number; class: string; number: number }>();
    for (const r of results) kids.set(r.family_id, [...(kids.get(r.family_id) ?? []), r]);
  }
  // 家族枠ごとの最新の記録
  const latest = new Map<string, (typeof rows)[number]>();
  for (const r of rows) latest.set(r.slot_id, r);

  const now = jstNow();
  const perSlot = slots.map((s) => ({ id: s.id, label: s.label, exitTime: s.exitTime, entered: 0, inside: 0, overdue: [] as string[] }));
  for (const r of latest.values()) {
    const children = sortChildren(kids.get(r.family_id) ?? []);
    // 家族のうち、最も遅く退場時刻を迎える時間枠に数える
    let target: (typeof perSlot)[number] | undefined;
    for (const ch of children) {
      const ts = resolveTimeSlot(ch, slots);
      const p = perSlot.find((x) => x.id === ts?.id);
      if (p && (!target || toMinutes(p.exitTime) > toMinutes(target.exitTime))) target = p;
    }
    if (!target) continue;
    target.entered++;
    if (r.exited_at === null) {
      target.inside++;
      const overdue = event.date < now.date || (event.date === now.date && now.minutes >= toMinutes(target.exitTime));
      if (overdue) target.overdue.push(`${children.map(childLabel).join("・")} 家族${r.slot_no}`);
    }
  }
  return { eventId, name: event.name, exitCheck: event.exit_check === 1, slots: perSlot };
}
