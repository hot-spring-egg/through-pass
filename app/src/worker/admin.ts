import { Hono } from "hono";
import { createMiddleware } from "hono/factory";
import { randomB64url, randomId, sha256Hex } from "../shared/b64";
import { resolveTimeSlot } from "../shared/judge";
import { childLabel, sortChildren, type ChildLabel } from "../shared/labels";
import { isHhmm, isJstStamp, isoToJstHhmm, jstNow, schoolYearOf, toMinutes } from "../shared/time";
import { addMinutesIso, audit, fail, insertMany, nowIso, readJson, runBatches, type AppEnv, type Role } from "./common";
import { eventTimeSlots, type EventRow } from "./family";
import { parseCsv, type Csv } from "./csv";
import { cardsAdmin } from "./cards";
import { exceptionsAdmin } from "./exceptions";
import { retentionAdmin } from "./retention";
import { yearAdmin } from "./renewal";
import { eventStats } from "./scan";
import { INVITE_MINUTES, requireFresh, requireStaff, validLabel } from "./staff-auth";

// 管理画面のAPI（設計書 4章・12章）

export const admin = new Hono<AppEnv>();

/** 管理画面を開ける接続元の制限（任意） */
const ipRestriction = createMiddleware<AppEnv>(async (c, next) => {
  const allowed = (c.env.ADMIN_ALLOWED_IPS ?? "").split(",").map((s) => s.trim()).filter(Boolean);
  if (allowed.length > 0) {
    const ip = c.req.header("cf-connecting-ip") ?? "";
    if (!allowed.includes(ip)) fail(403, "ip_not_allowed", "この場所からは管理画面を開けません");
  }
  await next();
});

admin.use("*", ipRestriction, requireStaff(["sysadmin", "admin"]));

// ---------------------------------------------------------------- 行事

export const CATEGORIES = ["全校公開", "学年公開", "学級公開", "人数制限", "申込制"] as const;

type SlotInput = { label?: unknown; entryOpen?: unknown; entryClose?: unknown; exitTime?: unknown; targets?: unknown };
type EventInput = {
  name?: unknown;
  category?: unknown;
  date?: unknown;
  maxPerFamily?: unknown;
  allowReentry?: unknown;
  exitCheck?: unknown;
  requiresRsvp?: unknown;
  rsvpDeadline?: unknown;
  status?: unknown;
  timeSlots?: unknown;
};
type ValidEvent = {
  name: string;
  category: string;
  date: string;
  maxPerFamily: number | null;
  allowReentry: boolean;
  exitCheck: boolean;
  requiresRsvp: boolean;
  rsvpDeadline: string | null;
  status: "draft" | "published" | "closed";
  timeSlots: { label: string; entryOpen: string; entryClose: string | null; exitTime: string; targets: { grade: number | null; class: string | null }[] }[];
};

export function validateEvent(b: EventInput): { ok: true; value: ValidEvent } | { ok: false; errors: string[] } {
  const errors: string[] = [];
  const name = typeof b.name === "string" ? b.name.trim() : "";
  if (!name || name.length > 60) errors.push("行事名を入力してください（60文字まで）");
  const category = typeof b.category === "string" && (CATEGORIES as readonly string[]).includes(b.category) ? b.category : "";
  if (!category) errors.push("区分を選んでください");
  const date = typeof b.date === "string" && /^\d{4}-\d{2}-\d{2}$/.test(b.date) && !Number.isNaN(Date.parse(b.date)) ? b.date : "";
  if (!date) errors.push("日付を入力してください");
  let maxPerFamily: number | null = null;
  if (b.maxPerFamily !== null && b.maxPerFamily !== undefined && b.maxPerFamily !== "") {
    const n = Number(b.maxPerFamily);
    if (!Number.isInteger(n) || n < 1 || n > 6) errors.push("1家族あたりの上限は1〜6人で入力してください");
    else maxPerFamily = n;
  }
  const status = b.status === "published" || b.status === "closed" ? b.status : "draft";
  const requiresRsvp = b.requiresRsvp === true;
  let rsvpDeadline: string | null = null;
  if (requiresRsvp) {
    if (!isJstStamp(b.rsvpDeadline)) errors.push("事前申込の締切日時を入力してください");
    else if (date && b.rsvpDeadline.slice(0, 10) > date) errors.push("事前申込の締切は、行事の日付までにしてください");
    else rsvpDeadline = b.rsvpDeadline;
  }
  const slotsIn = Array.isArray(b.timeSlots) ? (b.timeSlots as SlotInput[]) : [];
  if (slotsIn.length === 0) errors.push("時間枠を1つ以上作ってください");
  if (slotsIn.length > 30) errors.push("時間枠は30個までです");
  const seen = new Map<string, string>();
  const timeSlots: ValidEvent["timeSlots"] = [];
  slotsIn.forEach((s, i) => {
    const label = typeof s.label === "string" && s.label.trim() ? s.label.trim().slice(0, 30) : `時間枠${i + 1}`;
    const where = `「${label}」`;
    if (!isHhmm(s.entryOpen) || !isHhmm(s.exitTime)) {
      errors.push(`${where}の受付開始と退場時刻を入力してください`);
      return;
    }
    const entryClose = s.entryClose === null || s.entryClose === undefined || s.entryClose === "" ? null : s.entryClose;
    if (entryClose !== null && !isHhmm(entryClose)) {
      errors.push(`${where}の受付締切の形式が正しくありません`);
      return;
    }
    const open = toMinutes(s.entryOpen);
    const exit = toMinutes(s.exitTime);
    if (open >= exit) errors.push(`${where}の退場時刻は受付開始より後にしてください`);
    if (entryClose !== null && (toMinutes(entryClose) <= open || toMinutes(entryClose) > exit)) {
      errors.push(`${where}の受付締切は、受付開始から退場時刻までの間にしてください`);
    }
    const targetsIn = Array.isArray(s.targets) ? (s.targets as { grade?: unknown; class?: unknown }[]) : [];
    if (targetsIn.length === 0) errors.push(`${where}の対象（学年・学級）を選んでください`);
    const targets: { grade: number | null; class: string | null }[] = [];
    for (const t of targetsIn) {
      const grade = t.grade === null || t.grade === undefined || t.grade === "" ? null : Number(t.grade);
      if (grade !== null && (!Number.isInteger(grade) || grade < 1 || grade > 6)) {
        errors.push(`${where}の学年が正しくありません`);
        continue;
      }
      const klass = grade === null || t.class === null || t.class === undefined || t.class === "" ? null : String(t.class).replace(/組$/, "");
      const key = `${grade ?? "*"}-${klass ?? "*"}`;
      const desc = grade === null ? "全校" : klass === null ? `${grade}年` : `${grade}年${klass}組`;
      if (seen.has(key)) errors.push(`${desc}が「${seen.get(key)}」と${where}の両方に入っています`);
      seen.set(key, label);
      targets.push({ grade, class: klass });
    }
    timeSlots.push({ label, entryOpen: s.entryOpen, entryClose, exitTime: s.exitTime, targets });
  });
  if (errors.length > 0) return { ok: false, errors };
  return {
    ok: true,
    value: { name, category, date, maxPerFamily, allowReentry: b.allowReentry !== false, exitCheck: b.exitCheck === true, requiresRsvp, rsvpDeadline, status, timeSlots },
  };
}

async function loadEvent(db: D1Database, id: string) {
  const e = await db.prepare("SELECT * FROM events WHERE id = ?").bind(id).first<EventRow>();
  if (!e) fail(404, "not_found", "行事が見つかりません");
  const slots = (await eventTimeSlots(db, [id])).get(id) ?? [];
  return {
    id: e.id,
    name: e.name,
    category: e.category,
    date: e.date,
    maxPerFamily: e.max_per_family,
    allowReentry: e.allow_reentry === 1,
    exitCheck: e.exit_check === 1,
    requiresRsvp: e.requires_rsvp === 1,
    rsvpDeadline: e.rsvp_deadline,
    status: e.status,
    timeSlots: slots,
  };
}

function writeEventStatements(db: D1Database, id: string, v: ValidEvent, isNew: boolean): D1PreparedStatement[] {
  const stmts: D1PreparedStatement[] = [];
  if (isNew) {
    stmts.push(
      db.prepare(
        "INSERT INTO events (id, name, category, date, max_per_family, allow_reentry, exit_check, requires_rsvp, rsvp_deadline, status) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)",
      ).bind(id, v.name, v.category, v.date, v.maxPerFamily, v.allowReentry ? 1 : 0, v.exitCheck ? 1 : 0, v.requiresRsvp ? 1 : 0, v.rsvpDeadline, v.status),
    );
  } else {
    stmts.push(
      db.prepare(
        "UPDATE events SET name = ?, category = ?, date = ?, max_per_family = ?, allow_reentry = ?, exit_check = ?, requires_rsvp = ?, rsvp_deadline = ?, status = ? WHERE id = ?",
      ).bind(v.name, v.category, v.date, v.maxPerFamily, v.allowReentry ? 1 : 0, v.exitCheck ? 1 : 0, v.requiresRsvp ? 1 : 0, v.rsvpDeadline, v.status, id),
      db.prepare("DELETE FROM event_slot_targets WHERE time_slot_id IN (SELECT id FROM event_time_slots WHERE event_id = ?)").bind(id),
      db.prepare("DELETE FROM event_time_slots WHERE event_id = ?").bind(id),
    );
  }
  for (const s of v.timeSlots) {
    const sid = randomId("ts_");
    stmts.push(
      db.prepare("INSERT INTO event_time_slots (id, event_id, label, entry_open, entry_close, exit_time) VALUES (?, ?, ?, ?, ?, ?)")
        .bind(sid, id, s.label, s.entryOpen, s.entryClose, s.exitTime),
    );
    for (const t of s.targets) {
      stmts.push(db.prepare("INSERT INTO event_slot_targets (time_slot_id, grade, class) VALUES (?, ?, ?)").bind(sid, t.grade, t.class));
    }
  }
  return stmts;
}

admin.get("/events", async (c) => {
  const { results } = await c.env.DB.prepare("SELECT id, name, category, date, status, requires_rsvp = 1 AS requiresRsvp FROM events ORDER BY date DESC, name LIMIT 200").all();
  return c.json({ events: results, categories: CATEGORIES });
});

admin.get("/events/:id", async (c) => c.json(await loadEvent(c.env.DB, c.req.param("id"))));

admin.post("/events", async (c) => {
  const v = validateEvent(await readJson<EventInput>(c));
  if (!v.ok) return c.json({ error: "invalid", messages: v.errors }, 400);
  const id = randomId("e_");
  await c.env.DB.batch(writeEventStatements(c.env.DB, id, v.value, true));
  await audit(c, "event.create", { id, name: v.value.name, date: v.value.date, status: v.value.status });
  return c.json(await loadEvent(c.env.DB, id));
});

admin.put("/events/:id", async (c) => {
  const id = c.req.param("id");
  await loadEvent(c.env.DB, id);
  const v = validateEvent(await readJson<EventInput>(c));
  if (!v.ok) return c.json({ error: "invalid", messages: v.errors }, 400);
  await c.env.DB.batch(writeEventStatements(c.env.DB, id, v.value, false));
  await audit(c, "event.update", { id, name: v.value.name, date: v.value.date, status: v.value.status });
  return c.json(await loadEvent(c.env.DB, id));
});

admin.delete("/events/:id", async (c) => {
  const id = c.req.param("id");
  const used = await c.env.DB.prepare("SELECT 1 FROM entries WHERE event_id = ? LIMIT 1").bind(id).first();
  if (used) fail(409, "has_entries", "入校記録がある行事は削除できません。状態を「終了」にしてください");
  const db = c.env.DB;
  await db.batch([
    db.prepare("DELETE FROM event_slot_targets WHERE time_slot_id IN (SELECT id FROM event_time_slots WHERE event_id = ?)").bind(id),
    db.prepare("DELETE FROM event_time_slots WHERE event_id = ?").bind(id),
    db.prepare("DELETE FROM rsvps WHERE event_id = ?").bind(id),
    db.prepare("DELETE FROM paper_passes WHERE event_id = ?").bind(id),
    db.prepare("DELETE FROM events WHERE id = ?").bind(id),
  ]);
  await audit(c, "event.delete", { id });
  return c.json({ ok: true });
});

admin.get("/events/:id/stats", async (c) => c.json(await eventStats(c.env.DB, c.req.param("id"))));

/** 事前申込の集計：対象の家族ごとの回答（学級は、対象の児童のうちいちばん上の子の学級で数える） */
async function rsvpRows(db: D1Database, eventId: string) {
  const event = await db.prepare("SELECT * FROM events WHERE id = ?").bind(eventId).first<EventRow>();
  if (!event) fail(404, "not_found", "行事が見つかりません");
  const slots = (await eventTimeSlots(db, [eventId])).get(eventId) ?? [];
  const { results: kids } = await db
    .prepare("SELECT family_id, grade, class, number FROM children WHERE school_year = ?")
    .bind(schoolYearOf(event.date))
    .all<ChildLabel & { family_id: string }>();
  const byFamily = new Map<string, ChildLabel[]>();
  for (const k of kids) {
    if (!resolveTimeSlot(k, slots)) continue; // 対象外の児童
    byFamily.set(k.family_id, [...(byFamily.get(k.family_id) ?? []), k]);
  }
  const { results: answers } = await db
    .prepare("SELECT family_id, attending, people, updated_at FROM rsvps WHERE event_id = ?")
    .bind(eventId)
    .all<{ family_id: string; attending: number; people: number | null; updated_at: string }>();
  const answerOf = new Map(answers.map((a) => [a.family_id, a]));
  const rows = [...byFamily.entries()].map(([familyId, children]) => {
    const sorted = sortChildren(children);
    const a = answerOf.get(familyId);
    return { children: sorted, answer: a ? { attending: a.attending === 1, people: a.people, updatedAt: a.updated_at } : null };
  });
  rows.sort((x, y) => {
    const a = x.children[0];
    const b = y.children[0];
    return a.grade - b.grade || a.class.localeCompare(b.class, "ja", { numeric: true }) || a.number - b.number;
  });
  return { event, rows };
}

admin.get("/events/:id/rsvps", async (c) => {
  const { event, rows } = await rsvpRows(c.env.DB, c.req.param("id"));
  type Sum = { families: number; attending: number; people: number; declined: number; unanswered: number };
  const empty = (): Sum => ({ families: 0, attending: 0, people: 0, declined: 0, unanswered: 0 });
  const total = empty();
  const classes = new Map<string, Sum & { grade: number; class: string }>();
  for (const r of rows) {
    const top = r.children[0];
    const key = `${top.grade}|${top.class}`;
    if (!classes.has(key)) classes.set(key, { grade: top.grade, class: top.class, ...empty() });
    for (const s of [total, classes.get(key)!]) {
      s.families++;
      if (!r.answer) s.unanswered++;
      else if (r.answer.attending) {
        s.attending++;
        s.people += r.answer.people ?? 1;
      } else s.declined++;
    }
  }
  return c.json({
    name: event.name,
    date: event.date,
    requiresRsvp: event.requires_rsvp === 1,
    deadline: event.rsvp_deadline,
    total,
    classes: [...classes.values()],
  });
});

/** 事前申込の一覧CSV（児童の番号と回答だけ。未回答の家族も含む） */
admin.get("/events/:id/rsvps.csv", async (c) => {
  const id = c.req.param("id");
  const { rows } = await rsvpRows(c.env.DB, id);
  const lines = ["児童,回答,人数,回答日時"];
  for (const r of rows) {
    const when = r.answer ? `${jstNow(new Date(r.answer.updatedAt)).date} ${isoToJstHhmm(r.answer.updatedAt)}` : "";
    const ans = !r.answer ? "未回答" : r.answer.attending ? "参加" : "不参加";
    lines.push([r.children.map(childLabel).join("・"), ans, r.answer?.attending ? (r.answer.people ?? "") : "", when].join(","));
  }
  await audit(c, "event.rsvp_export", { id });
  return new Response("\uFEFF" + lines.join("\r\n"), {
    headers: { "content-type": "text/csv; charset=utf-8", "content-disposition": `attachment; filename="rsvps_${id}.csv"` },
  });
});

/** 入校記録のCSV（番号だけ） */
admin.get("/events/:id/entries.csv", async (c) => {
  const id = c.req.param("id");
  const e = await loadEvent(c.env.DB, id);
  const year = Number(e.date.slice(0, 4)) - (Number(e.date.slice(5, 7)) < 4 ? 1 : 0);
  const { results } = await c.env.DB
    .prepare(
      `SELECT en.entered_at, en.exited_at, en.override, en.offline, en.method, g.slot_no,
              (SELECT group_concat(grade || '-' || class || '-' || number, ' ') FROM children ch WHERE ch.family_id = en.family_id AND ch.school_year = ?) AS kids
         FROM entries en JOIN guardian_slots g ON g.id = en.slot_id WHERE en.event_id = ? ORDER BY en.entered_at, en.id`,
    )
    .bind(year, id)
    .all<{ entered_at: string; exited_at: string | null; override: number; offline: number; method: string; slot_no: number; kids: string | null }>();
  const lines = ["児童（年-組-番号）,家族番号,入場,退場,職員判断,オフライン,方法"];
  const METHOD: Record<string, string> = { app: "スマホ", paper: "紙のQR", manual: "手動" };
  for (const r of results) lines.push([r.kids ?? "", r.slot_no, r.entered_at, r.exited_at ?? "", r.override ? "あり" : "", r.offline ? "あり" : "", METHOD[r.method] ?? r.method].join(","));
  await audit(c, "event.export", { id });
  return new Response("﻿" + lines.join("\r\n"), {
    headers: { "content-type": "text/csv; charset=utf-8", "content-disposition": `attachment; filename="entries_${id}.csv"` },
  });
});

// ---------------------------------------------------------------- 取込（tools/issue_cards の出力）


function expectHeader(name: string, rows: Csv, header: string[]): string[][] {
  if (rows.length === 0 || rows[0].join(",") !== header.join(",")) fail(400, "bad_csv", `${name} の1行目が「${header.join(",")}」ではありません`);
  return rows.slice(1);
}

admin.post("/import", requireFresh, async (c) => {
  const body = await readJson<Record<string, unknown>>(c);
  const files = ["families", "children", "guardian_slots", "invite_codes"] as const;
  for (const f of files) if (typeof body[f] !== "string") fail(400, "bad_request", `${f}.csv が必要です`);
  const families = expectHeader("families.csv", parseCsv(body.families as string), ["id", "needs_check"]);
  const children = expectHeader("children.csv", parseCsv(body.children as string), ["family_id", "school_year", "grade", "class", "number"]);
  const slots = expectHeader("guardian_slots.csv", parseCsv(body.guardian_slots as string), ["id", "family_id", "slot_no", "public_key", "status"]);
  const codes = expectHeader("invite_codes.csv", parseCsv(body.invite_codes as string), ["code_hash", "slot_id", "expires_at", "used_at"]);

  const errors: string[] = [];
  const famIds = new Set(families.map((r) => r[0]));
  if (famIds.size !== families.length) errors.push("families.csv に重複したIDがあります");
  for (const r of families) if (!/^f_[a-z0-9]{16}$/.test(r[0])) errors.push(`families.csv のID「${r[0]}」が正しくありません`);
  const slotIds = new Set<string>();
  for (const r of slots) {
    if (!/^s_[a-z0-9]{16}$/.test(r[0]) || !famIds.has(r[1]) || !/^[1-6]$/.test(r[2])) errors.push(`guardian_slots.csv の行「${r.join(",")}」が正しくありません`);
    slotIds.add(r[0]);
  }
  for (const r of children) {
    if (!famIds.has(r[0]) || !/^\d{4}$/.test(r[1]) || !/^[1-6]$/.test(r[2]) || !r[3] || !/^\d+$/.test(r[4])) errors.push(`children.csv の行「${r.join(",")}」が正しくありません`);
  }
  for (const r of codes) {
    if (!/^[0-9a-f]{64}$/.test(r[0]) || !slotIds.has(r[1]) || Number.isNaN(Date.parse(r[2]))) errors.push(`invite_codes.csv の行「${r[0].slice(0, 12)}…」が正しくありません`);
  }
  if (errors.length > 0) return c.json({ error: "invalid", messages: errors.slice(0, 20) }, 400);

  // すでに登録されている番号・IDとの重複を確認する
  const db = c.env.DB;
  for (let i = 0; i < children.length; i += 25) {
    const chunk = children.slice(i, i + 25);
    const where = chunk.map(() => "(school_year = ? AND grade = ? AND class = ? AND number = ?)").join(" OR ");
    const dup = await db.prepare(`SELECT school_year, grade, class, number FROM children WHERE ${where} LIMIT 5`)
      .bind(...chunk.flatMap((r) => [Number(r[1]), Number(r[2]), r[3], Number(r[4])]))
      .all<{ school_year: number; grade: number; class: string; number: number }>();
    if (dup.results.length > 0) {
      return c.json({ error: "duplicate", messages: dup.results.map((d) => `${d.school_year}年度 ${childLabel(d)} はすでに登録されています`) }, 409);
    }
  }

  const issuedAt = nowIso();
  const stmts: D1PreparedStatement[] = [
    ...insertMany(db, "families", ["id"], families.map((r) => [r[0]])),
    ...insertMany(db, "children", ["family_id", "school_year", "grade", "class", "number"], children.map((r) => [r[0], Number(r[1]), Number(r[2]), r[3], Number(r[4])])),
    ...insertMany(db, "guardian_slots", ["id", "family_id", "slot_no"], slots.map((r) => [r[0], r[1], Number(r[2])])),
    ...insertMany(db, "invite_codes", ["code_hash", "slot_id", "expires_at", "issued_at"], codes.map((r) => [r[0], r[1], new Date(r[2]).toISOString(), issuedAt])),
  ];
  await runBatches(db, stmts);

  await audit(c, "import.cards", { families: families.length, children: children.length, slots: slots.length, codes: codes.length });
  return c.json({ ok: true, families: families.length, children: children.length, slots: slots.length, codes: codes.length });
});

// ---------------------------------------------------------------- 家族枠

admin.get("/families", async (c) => {
  const year = Number(c.req.query("year"));
  const grade = Number(c.req.query("grade"));
  const klass = c.req.query("class") ?? "";
  if (!year || !grade || !klass) fail(400, "bad_request", "年度・学年・組を指定してください");
  const db = c.env.DB;
  const { results: kids } = await db
    .prepare("SELECT family_id, number FROM children WHERE school_year = ? AND grade = ? AND class = ? ORDER BY number")
    .bind(year, grade, klass)
    .all<{ family_id: string; number: number }>();
  const famIds = [...new Set(kids.map((k) => k.family_id))];
  const slots = new Map<string, { id: string; slotNo: number; status: string; registeredAt: string | null }[]>();
  const flags = new Map<string, boolean>();
  for (let i = 0; i < famIds.length; i += 90) {
    const chunk = famIds.slice(i, i + 90);
    const ph = chunk.map(() => "?").join(",");
    const s = await db.prepare(`SELECT id, family_id, slot_no, status, registered_at FROM guardian_slots WHERE family_id IN (${ph}) ORDER BY slot_no`)
      .bind(...chunk)
      .all<{ id: string; family_id: string; slot_no: number; status: string; registered_at: string | null }>();
    for (const r of s.results) slots.set(r.family_id, [...(slots.get(r.family_id) ?? []), { id: r.id, slotNo: r.slot_no, status: r.status, registeredAt: r.registered_at }]);
    const f = await db.prepare(`SELECT id, needs_check FROM families WHERE id IN (${ph})`).bind(...chunk).all<{ id: string; needs_check: number }>();
    for (const r of f.results) flags.set(r.id, r.needs_check === 1);
  }
  // 兄弟姉妹（同じ家族の、この学級以外の児童）
  const siblings = new Map<string, string[]>();
  for (let i = 0; i < famIds.length; i += 90) {
    const chunk = famIds.slice(i, i + 90);
    const r = await db
      .prepare(`SELECT family_id, grade, class, number FROM children WHERE school_year = ? AND family_id IN (${chunk.map(() => "?").join(",")})`)
      .bind(year, ...chunk)
      .all<{ family_id: string; grade: number; class: string; number: number }>();
    for (const ch of r.results) {
      if (ch.grade === grade && ch.class === klass) continue;
      siblings.set(ch.family_id, [...(siblings.get(ch.family_id) ?? []), childLabel(ch)]);
    }
  }
  const links = new Map<string, { id: number; children: string }[]>();
  for (let i = 0; i < famIds.length; i += 90) {
    const chunk = famIds.slice(i, i + 90);
    const r = await db
      .prepare(`SELECT id, into_family_id, child_ids FROM family_links WHERE unlinked_at IS NULL AND into_family_id IN (${chunk.map(() => "?").join(",")})`)
      .bind(...chunk)
      .all<{ id: number; into_family_id: string; child_ids: string }>();
    for (const l of r.results) {
      // 結びつけたときの児童を、進級後の同じ児童までたどる
      const ch = await db
        .prepare(
          `SELECT grade, class, number FROM children WHERE school_year = ? AND id IN (
             WITH RECURSIVE chain(id) AS (
               SELECT value FROM json_each(?)
               UNION SELECT c.id FROM children c JOIN chain ON c.prev_child_id = chain.id)
             SELECT id FROM chain)`,
        )
        .bind(year, l.child_ids)
        .all<{ grade: number; class: string; number: number }>();
      links.set(l.into_family_id, [...(links.get(l.into_family_id) ?? []), { id: l.id, children: ch.results.map(childLabel).join("・") || "（今年度の在籍なし）" }]);
    }
  }
  return c.json({
    families: kids.map((k) => ({
      familyId: k.family_id,
      number: k.number,
      needsCheck: flags.get(k.family_id) ?? false,
      slots: slots.get(k.family_id) ?? [],
      siblings: siblings.get(k.family_id) ?? [],
      links: links.get(k.family_id) ?? [],
    })),
  });
});

admin.get("/classes", async (c) => {
  const year = Number(c.req.query("year"));
  const { results } = await c.env.DB.prepare("SELECT grade, class, COUNT(*) AS n FROM children WHERE school_year = ? GROUP BY grade, class ORDER BY grade, class")
    .bind(year)
    .all<{ grade: number; class: string; n: number }>();
  return c.json({ classes: results });
});

admin.post("/slots/:id/disable", requireFresh, async (c) => {
  const id = c.req.param("id");
  const db = c.env.DB;
  const r = await db.batch([
    db.prepare("UPDATE guardian_slots SET status = 'disabled' WHERE id = ?").bind(id),
    db.prepare("UPDATE invite_codes SET expires_at = ? WHERE slot_id = ? AND used_at IS NULL").bind(nowIso(), id),
  ]);
  if (r[0].meta.changes !== 1) fail(404, "not_found", "家族枠が見つかりません");
  await audit(c, "slot.disable", { slotId: id });
  return c.json({ ok: true });
});

admin.post("/families/:id/needs-check", requireFresh, async (c) => {
  const id = c.req.param("id");
  const body = await readJson<{ value?: unknown }>(c);
  const value = body.value === true;
  const r = await c.env.DB.prepare("UPDATE families SET needs_check = ? WHERE id = ?").bind(value ? 1 : 0, id).run();
  if (r.meta.changes !== 1) fail(404, "not_found", "家族が見つかりません");
  await audit(c, value ? "family.needs_check_on" : "family.needs_check_off", { familyId: id });
  return c.json({ ok: true });
});

/** 兄弟姉妹の結びつけを解除する（家庭の事情・誤った結びつけ） */
admin.post("/links/:id/unlink", requireFresh, async (c) => {
  const id = Number(c.req.param("id"));
  const db = c.env.DB;
  const l = await db
    .prepare("UPDATE family_links SET unlinked_at = ? WHERE id = ? AND unlinked_at IS NULL RETURNING into_family_id, absorbed_family_id, child_ids")
    .bind(nowIso(), id)
    .first<{ into_family_id: string; absorbed_family_id: string; child_ids: string }>();
  if (!l) fail(404, "not_found", "結びつけが見つかりません");
  const ids = JSON.parse(l.child_ids) as number[];
  const stmts: D1PreparedStatement[] = [];
  if (ids.length > 0) {
    stmts.push(
      // 結びつけたときの児童と、年度更新で進級した後の同じ児童（prev_child_id でたどる）を戻す
      db
        .prepare(
          `UPDATE children SET family_id = ? WHERE family_id = ? AND id IN (
             WITH RECURSIVE chain(id) AS (
               SELECT value FROM json_each(?)
               UNION SELECT c.id FROM children c JOIN chain ON c.prev_child_id = chain.id)
             SELECT id FROM chain)`,
        )
        .bind(l.absorbed_family_id, l.into_family_id, JSON.stringify(ids)),
    );
  }
  // 結びつけのときに止めた枠（鍵のない枠）を未登録に戻す。登録コードは失効しているので、カードの再発行が必要
  stmts.push(
    db.prepare("UPDATE guardian_slots SET status = 'unregistered' WHERE family_id = ? AND status = 'disabled' AND public_key IS NULL AND slot_no <= 6").bind(l.absorbed_family_id),
  );
  await db.batch(stmts);
  await audit(c, "family.unlink", { linkId: id });
  return c.json({ ok: true });
});

// ---------------------------------------------------------------- 職員アカウント

const ROLE_LABEL: Record<Role, string> = { sysadmin: "システム管理者", admin: "管理者", reception: "受付" };

function canManage(actor: Role, target: Role): boolean {
  if (actor === "sysadmin") return true;
  return actor === "admin" && target === "reception";
}

admin.get("/staff", async (c) => {
  const { results } = await c.env.DB
    .prepare(
      `SELECT s.id, s.label, s.role, s.status, s.created_at, s.event_days_only,
              (SELECT MAX(last_used_at) FROM staff_credentials WHERE staff_id = s.id) AS last_login
         FROM staff s ORDER BY CASE s.role WHEN 'sysadmin' THEN 0 WHEN 'admin' THEN 1 ELSE 2 END, s.label`,
    )
    .all();
  return c.json({ staff: results, roles: ROLE_LABEL });
});

admin.post("/staff/invites", requireFresh, async (c) => {
  const body = await readJson<{ role?: unknown; label?: unknown; eventDaysOnly?: unknown }>(c);
  const role = body.role as Role;
  const eventDaysOnly = role === "reception" && body.eventDaysOnly === true;
  if (!(role in ROLE_LABEL)) fail(400, "bad_request", "役割を選んでください");
  if (!validLabel(body.label)) fail(400, "bad_request", "アカウント名を入力してください（30文字まで）");
  const staff = c.get("staff");
  if (!canManage(staff.role, role)) fail(403, "forbidden", `${ROLE_LABEL[role]}のアカウントを発行する権限がありません`);
  const label = body.label.trim();
  const db = c.env.DB;
  if (await db.prepare("SELECT 1 FROM staff WHERE label = ?").bind(label).first()) fail(409, "label_taken", "同じ名前のアカウントがすでにあります");
  const token = randomB64url(24);
  const expiresAt = addMinutesIso(INVITE_MINUTES);
  await db.prepare("INSERT INTO staff_invites (token_hash, role, label, created_by, expires_at, event_days_only) VALUES (?, ?, ?, ?, ?, ?)")
    .bind(await sha256Hex(token), role, label, staff.id, expiresAt, eventDaysOnly ? 1 : 0)
    .run();
  await audit(c, "staff.invite", { role, label, eventDaysOnly });
  return c.json({ url: `${new URL(c.req.url).origin}/staff#invite=${token}`, expiresAt });
});

admin.post("/staff/:id/status", requireFresh, async (c) => {
  const id = c.req.param("id");
  const body = await readJson<{ status?: unknown }>(c);
  const status = body.status === "suspended" ? "suspended" : "active";
  const actor = c.get("staff");
  if (id === actor.id) fail(400, "self", "自分のアカウントは停止できません");
  const db = c.env.DB;
  const target = await db.prepare("SELECT role, label FROM staff WHERE id = ?").bind(id).first<{ role: Role; label: string }>();
  if (!target) fail(404, "not_found", "アカウントが見つかりません");
  if (!canManage(actor.role, target.role)) fail(403, "forbidden", "このアカウントを変更する権限がありません");
  await db.batch([
    db.prepare("UPDATE staff SET status = ? WHERE id = ?").bind(status, id),
    db.prepare("DELETE FROM sessions WHERE staff_id = ?").bind(id),
  ]);
  await audit(c, status === "suspended" ? "staff.suspend" : "staff.resume", { label: target.label });
  return c.json({ ok: true });
});

/** 受付アカウントを、行事のある日だけ使えるようにする／いつでも使えるようにする */
admin.post("/staff/:id/event-days", requireFresh, async (c) => {
  const id = c.req.param("id");
  const body = await readJson<{ on?: unknown }>(c);
  const on = body.on === true;
  const actor = c.get("staff");
  const db = c.env.DB;
  const target = await db.prepare("SELECT role, label FROM staff WHERE id = ?").bind(id).first<{ role: Role; label: string }>();
  if (!target) fail(404, "not_found", "アカウントが見つかりません");
  if (target.role !== "reception") fail(400, "bad_request", "受付アカウントだけ設定できます");
  if (!canManage(actor.role, target.role)) fail(403, "forbidden", "このアカウントを変更する権限がありません");
  await db.prepare("UPDATE staff SET event_days_only = ? WHERE id = ?").bind(on ? 1 : 0, id).run();
  await audit(c, on ? "staff.event_days_on" : "staff.event_days_off", { label: target.label });
  return c.json({ ok: true });
});

// ---------------------------------------------------------------- ログインのお知らせ（設計書 12.2）

/** 確認していないお知らせ（新しい端末からのログイン、ログインの失敗） */
admin.get("/security-alerts", async (c) => {
  const { results } = await c.env.DB.prepare(
    "SELECT id, at, last_at, kind, staff_id, staff_label, count FROM security_alerts WHERE ack_at IS NULL ORDER BY id DESC LIMIT 50",
  ).all<{ id: number; at: string; last_at: string; kind: string; staff_id: string | null; staff_label: string | null; count: number }>();
  const me = c.get("staff");
  // 自分のアカウントについてのお知らせは、ほかの管理者が確認する
  return c.json({ alerts: results.map((a) => ({ ...a, mine: a.staff_id === me.id })) });
});

admin.post("/security-alerts/:id/ack", async (c) => {
  const id = Number(c.req.param("id"));
  const me = c.get("staff");
  const db = c.env.DB;
  const a = await db.prepare("SELECT kind, staff_id, staff_label FROM security_alerts WHERE id = ? AND ack_at IS NULL").bind(id).first<{
    kind: string;
    staff_id: string | null;
    staff_label: string | null;
  }>();
  if (!a) fail(404, "not_found", "お知らせが見つかりません");
  if (a.staff_id === me.id) fail(403, "self", "自分のアカウントのお知らせは、ほかの管理者が確認してください");
  await db.prepare("UPDATE security_alerts SET ack_by = ?, ack_at = ? WHERE id = ?").bind(me.label, nowIso(), id).run();
  await audit(c, "security.ack", { kind: a.kind, label: a.staff_label });
  return c.json({ ok: true });
});

// ---------------------------------------------------------------- 操作ログ

admin.get("/audit", async (c) => {
  const { results } = await c.env.DB.prepare("SELECT at, staff_label, action, detail FROM audit_log ORDER BY id DESC LIMIT 300").all();
  return c.json({ log: results });
});

// ---------------------------------------------------------------- 年度更新・年度初めの手続き（renewal.ts）

admin.route("/", yearAdmin);
admin.route("/", cardsAdmin);
admin.route("/", exceptionsAdmin);
admin.route("/", retentionAdmin);
