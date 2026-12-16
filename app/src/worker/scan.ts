import { Hono } from "hono";
import { randomId, sha256Hex } from "../shared/b64";
import { judge, resolveTimeSlot, type JudgeResult } from "../shared/judge";
import { childLabel, sortChildren } from "../shared/labels";
import { jstNow, schoolYearOf, toMinutes } from "../shared/time";
import { TOKEN_MAX_AGE_SEC, parsePaperToken, parsePassToken, passMessage, verifyMessage } from "../shared/token";
import { SYNC_BATCH, SYNC_MAX_SKEW_SEC, type OfflineFamily, type OfflinePackage, type OfflinePaper, type OfflineSlot } from "../shared/offline";
import { addMinutesIso, audit, fail, nowIso, readJson, safeEqual, type AppEnv, type Ctx } from "./common";
import { eventTimeSlots, familyChildren, familyEntries, familyRsvp, type EventRow } from "./family";
import { requireStaff } from "./staff-auth";

// 受付（設計書 5章）

export const scan = new Hono<AppEnv>();
scan.use("*", requireStaff(["sysadmin", "admin", "reception"]));

type ScanResponse = JudgeResult & { slotNo: number | null; pendingId: string | null; recorded: boolean; paper?: boolean };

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

/** 読み取ったQRが示す家族枠 */
type Holder = {
  slotId: string;
  familyId: string;
  slotNo: number;
  status: "unregistered" | "active" | "disabled";
  needsCheck: boolean;
  paperId: string | null;
};

/** QR（スマホ・紙）を確かめて、家族枠を返す（1・2の判定と、紙のQRの使用済みの確認） */
async function resolveHolder(db: D1Database, raw: string, eventId: string, mode: "entry" | "exit"): Promise<Holder | ScanResponse> {
  const paper = parsePaperToken(raw);
  if (paper) {
    const p = await db
      .prepare(
        `SELECT pp.event_id, pp.slot_id, pp.family_id, pp.secret_hash, pp.used_at, s.slot_no, s.status, f.needs_check
           FROM paper_passes pp JOIN guardian_slots s ON s.id = pp.slot_id JOIN families f ON f.id = pp.family_id WHERE pp.id = ?`,
      )
      .bind(paper.paperId)
      .first<{ event_id: string; slot_id: string; family_id: string; secret_hash: string; used_at: string | null; slot_no: number; status: Holder["status"]; needs_check: number }>();
    if (!p || !safeEqual(await sha256Hex(paper.secret), p.secret_hash)) return ng("invalid", "無効なQRです");
    if (p.event_id !== eventId) return ng("other_event", "別の行事の紙のQRです");
    if (mode === "entry" && p.used_at) return ng("paper_used", "この紙のQRは使用済みです（入場は1回だけです）");
    // 紙のQRは、スマホを登録していない枠でも使える（無効にした枠は使えない）
    return {
      slotId: p.slot_id,
      familyId: p.family_id,
      slotNo: p.slot_no,
      status: p.status === "disabled" ? "disabled" : "active",
      needsCheck: p.needs_check === 1,
      paperId: paper.paperId,
    };
  }
  const token = parsePassToken(raw);
  if (!token) return ng("invalid", "無効なQRです");
  if (token.eventId !== eventId) return ng("other_event", "別の行事のQRです");
  const slot = await db
    .prepare("SELECT s.id, s.family_id, s.slot_no, s.public_key, s.status, f.needs_check FROM guardian_slots s JOIN families f ON f.id = s.family_id WHERE s.id = ?")
    .bind(token.slotId)
    .first<{ id: string; family_id: string; slot_no: number; public_key: string | null; status: Holder["status"]; needs_check: number }>();
  // 1. 署名
  if (!slot || !slot.public_key || !(await verifyMessage(JSON.parse(slot.public_key), passMessage(token.slotId, token.eventId, token.ts), token.sig))) {
    return ng("invalid", "無効なQRです");
  }
  // 2. 有効期間
  if (Math.abs(Date.now() / 1000 - token.ts) > TOKEN_MAX_AGE_SEC) return ng("expired", "QRの期限が切れています。画面を更新してもらってください");
  return { slotId: slot.id, familyId: slot.family_id, slotNo: slot.slot_no, status: slot.status, needsCheck: slot.needs_check === 1, paperId: null };
}

/** 家族の状況を読み込んで判定する（3〜9） */
async function judgeHolder(db: D1Database, event: EventRow, h: Holder, mode: "entry" | "exit"): Promise<JudgeResult> {
  const now = jstNow();
  const [children, slotsMap, entries, rsvp] = await Promise.all([
    familyChildren(db, h.familyId, schoolYearOf(event.date)),
    eventTimeSlots(db, [event.id]),
    familyEntries(db, event.id, h.familyId),
    event.requires_rsvp === 1 ? familyRsvp(db, event.id, h.familyId) : Promise.resolve(null),
  ]);
  return judge({
    mode,
    today: now.date,
    nowMinutes: now.minutes,
    slotId: h.slotId,
    slotStatus: h.status,
    needsCheck: h.needsCheck,
    event: { date: event.date, status: event.status, maxPerFamily: event.max_per_family, allowReentry: event.allow_reentry === 1, requiresRsvp: event.requires_rsvp === 1 },
    timeSlots: slotsMap.get(event.id) ?? [],
    children,
    familyEntries: entries,
    rsvp,
  });
}

/** QRを読み取って判定する */
scan.post("/", async (c) => {
  const body = await readJson<{ token?: unknown; eventId?: unknown; mode?: unknown }>(c);
  const mode = body.mode === "exit" ? "exit" : "entry";
  if (typeof body.eventId !== "string") fail(400, "bad_request", "行事を選んでください");
  if (typeof body.token !== "string" || body.token.length > 300) return c.json(ng("invalid", "無効なQRです"));
  const db = c.env.DB;
  const h = await resolveHolder(db, body.token, body.eventId, mode);
  if ("level" in h) return c.json(h);
  const event = await db.prepare("SELECT * FROM events WHERE id = ?").bind(body.eventId).first<EventRow>();
  if (!event) return c.json(ng("invalid", "無効なQRです"));
  const result = await judgeHolder(db, event, h, mode);

  const res: ScanResponse = { ...result, slotNo: h.needsCheck ? null : h.slotNo, pendingId: null, recorded: false, paper: h.paperId !== null };
  const staff = c.get("staff");
  if (result.level === "ok") {
    res.recorded = await record(c, mode, event.id, h.slotId, h.familyId, { override: false, method: h.paperId ? "paper" : "app", paperId: h.paperId });
    if (!res.recorded && h.paperId && mode === "entry") return c.json(ng("paper_used", "この紙のQRは使用済みです（入場は1回だけです）"));
  } else if (result.level === "warn") {
    res.pendingId = randomId("p_");
    await db.batch([
      db.prepare("DELETE FROM scan_pending WHERE expires_at < ?").bind(nowIso()),
      db.prepare("INSERT INTO scan_pending (id, event_id, slot_id, family_id, mode, staff_id, expires_at, paper_id) VALUES (?, ?, ?, ?, ?, ?, ?, ?)")
        .bind(res.pendingId, event.id, h.slotId, h.familyId, mode, staff.id, addMinutesIso(2), h.paperId),
    ]);
  }
  return c.json(res);
});

/** ⚠ の結果を、職員の判断で許可して記録する */
scan.post("/confirm", async (c) => {
  const body = await readJson<{ pendingId?: unknown }>(c);
  if (typeof body.pendingId !== "string") fail(400, "bad_request", "pendingId が必要です");
  const staff = c.get("staff");
  const p = await c.env.DB.prepare("DELETE FROM scan_pending WHERE id = ? AND staff_id = ? RETURNING event_id, slot_id, family_id, mode, expires_at, paper_id")
    .bind(body.pendingId, staff.id)
    .first<{ event_id: string; slot_id: string; family_id: string; mode: "entry" | "exit"; expires_at: string; paper_id: string | null }>();
  if (!p || p.expires_at < nowIso()) fail(410, "pending_expired", "時間切れです。もう一度読み取ってください");
  const recorded = await record(c, p.mode, p.event_id, p.slot_id, p.family_id, { override: true, method: p.paper_id ? "paper" : "app", paperId: p.paper_id });
  if (!recorded && p.paper_id && p.mode === "entry") fail(409, "paper_used", "この紙のQRは使用済みです（入場は1回だけです）");
  return c.json({ ok: true, recorded });
});

export type EntryMethod = "app" | "paper" | "manual";

/** 入退校を記録する。紙のQRでの入場は、使用済みでなければ記録して使用済みにする */
export async function record(
  c: Ctx,
  mode: "entry" | "exit",
  eventId: string,
  slotId: string,
  familyId: string,
  opts: { override: boolean; method: EntryMethod; paperId?: string | null },
): Promise<boolean> {
  const db = c.env.DB;
  const staff = c.get("staff");
  const now = nowIso();
  if (mode === "exit") {
    const r = await db
      .prepare(
        `UPDATE entries SET exited_at = ? WHERE id = (
           SELECT id FROM entries WHERE event_id = ? AND slot_id = ? AND exited_at IS NULL ORDER BY entered_at DESC, id DESC LIMIT 1)`,
      )
      .bind(now, eventId, slotId)
      .run();
    return r.meta.changes === 1;
  }
  // 紙のQR：まだ使われていないときだけ記録する（同時に読み取られても1回だけ）
  const unusedPaper = opts.paperId ? "AND EXISTS (SELECT 1 FROM paper_passes WHERE id = ? AND used_at IS NULL)" : "";
  const paperArgs = opts.paperId ? [opts.paperId] : [];
  // 入場：すでに入場中の記録があれば閉じてから新しく記録する（職員判断で入場済みを許可した場合）
  const results = await db.batch([
    db.prepare(`UPDATE entries SET exited_at = ? WHERE event_id = ? AND slot_id = ? AND exited_at IS NULL ${unusedPaper}`).bind(now, eventId, slotId, ...paperArgs),
    db.prepare(`INSERT INTO entries (event_id, slot_id, family_id, entered_at, override, staff_id, method) SELECT ?, ?, ?, ?, ?, ?, ? WHERE 1 ${unusedPaper}`)
      .bind(eventId, slotId, familyId, now, opts.override ? 1 : 0, staff.id, opts.method, ...paperArgs),
    ...(opts.paperId ? [db.prepare("UPDATE paper_passes SET used_at = ? WHERE id = ? AND used_at IS NULL").bind(now, opts.paperId)] : []),
  ]);
  return results[1].meta.changes === 1;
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
         FROM entries e JOIN guardian_slots g ON g.id = e.slot_id WHERE e.event_id = ? ORDER BY e.entered_at, e.id`,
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

// ---- オフライン受付（設計書 6章） ----

/**
 * 判定用データ（今日の公開中の行事1つ分）。受付端末が通信できるうちに取り込み、圏外では端末の中で判定する。
 * 中身は対象の家族の児童の番号・家族枠のID・公開鍵・申込・取り込み時点の入退校記録だけ（個人情報は含まない）。
 */
scan.get("/events/:id/offline", async (c) => {
  const db = c.env.DB;
  const id = c.req.param("id");
  const event = await db.prepare("SELECT * FROM events WHERE id = ?").bind(id).first<EventRow>();
  if (!event || event.status !== "published" || event.date !== jstNow().date) fail(404, "not_found", "今日の公開中の行事ではありません");
  const year = schoolYearOf(event.date);
  const timeSlots = (await eventTimeSlots(db, [id])).get(id) ?? [];
  const [kids, slots, rsvps, entries] = await Promise.all([
    db.prepare("SELECT ch.family_id, ch.grade, ch.class, ch.number, f.needs_check FROM children ch JOIN families f ON f.id = ch.family_id WHERE ch.school_year = ?")
      .bind(year)
      .all<{ family_id: string; grade: number; class: string; number: number; needs_check: number }>(),
    db.prepare("SELECT id, family_id, slot_no, status, public_key FROM guardian_slots WHERE public_key IS NOT NULL AND status IN ('active', 'disabled')")
      .all<{ id: string; family_id: string; slot_no: number; status: "active" | "disabled"; public_key: string }>(),
    event.requires_rsvp === 1
      ? db.prepare("SELECT family_id, attending, people FROM rsvps WHERE event_id = ?").bind(id).all<{ family_id: string; attending: number; people: number | null }>()
      : Promise.resolve({ results: [] as { family_id: string; attending: number; people: number | null }[] }),
    db.prepare("SELECT family_id, slot_id, entered_at, exited_at FROM entries WHERE event_id = ? ORDER BY entered_at, id")
      .bind(id)
      .all<{ family_id: string; slot_id: string; entered_at: string; exited_at: string | null }>(),
  ]);

  // 対象の学年・学級の児童がいる家族だけ
  const families = new Map<string, OfflineFamily>();
  for (const k of kids.results) {
    const f = families.get(k.family_id) ?? { id: k.family_id, needsCheck: k.needs_check === 1, children: [], rsvp: null, entries: [] };
    f.children.push({ grade: k.grade, class: k.class, number: k.number });
    families.set(k.family_id, f);
  }
  for (const [fid, f] of families) if (!f.children.some((ch) => resolveTimeSlot(ch, timeSlots))) families.delete(fid);
  for (const r of rsvps.results) {
    const f = families.get(r.family_id);
    if (f) f.rsvp = { attending: r.attending === 1, people: r.people };
  }
  for (const e of entries.results) families.get(e.family_id)?.entries.push({ slotId: e.slot_id, enteredAt: e.entered_at, exitedAt: e.exited_at });
  const offlineSlots: OfflineSlot[] = slots.results
    .filter((s) => families.has(s.family_id))
    .map((s) => ({ id: s.id, familyId: s.family_id, slotNo: s.slot_no, status: s.status, publicKey: JSON.parse(s.public_key) as JsonWebKey }));

  // 紙のQR（秘密の値のハッシュだけ。端末で読み取ったQRのハッシュと比べる）
  const { results: paperRows } = await db
    .prepare(
      `SELECT pp.id, pp.slot_id, pp.family_id, pp.secret_hash, pp.used_at, s.slot_no, s.status
         FROM paper_passes pp JOIN guardian_slots s ON s.id = pp.slot_id WHERE pp.event_id = ?`,
    )
    .bind(id)
    .all<{ id: string; slot_id: string; family_id: string; secret_hash: string; used_at: string | null; slot_no: number; status: string }>();
  const papers: OfflinePaper[] = paperRows
    .filter((p) => families.has(p.family_id))
    .map((p) => ({ id: p.id, hash: p.secret_hash, slotId: p.slot_id, familyId: p.family_id, slotNo: p.slot_no, disabled: p.status === "disabled", used: p.used_at !== null }));

  const pkg: OfflinePackage = {
    eventId: id,
    name: event.name,
    exitCheck: event.exit_check === 1,
    event: { date: event.date, status: event.status, maxPerFamily: event.max_per_family, allowReentry: event.allow_reentry === 1, requiresRsvp: event.requires_rsvp === 1 },
    timeSlots,
    slots: offlineSlots,
    families: [...families.values()],
    papers,
    serverTime: Math.floor(Date.now() / 1000),
  };
  // 自動の取り直しは記録しない（最初の取り込みだけ操作ログに残す）
  if (c.req.query("refresh") !== "1") await audit(c, "scan.offline", { id, families: families.size });
  c.header("cache-control", "no-store");
  return c.json(pkg);
});

type SyncRecord = { clientId: string; mode: "entry" | "exit"; at: string; override: boolean; token: string };

function isSyncRecord(v: unknown): v is SyncRecord {
  if (!v || typeof v !== "object") return false;
  const r = v as Record<string, unknown>;
  return (
    typeof r.clientId === "string" &&
    /^[A-Za-z0-9_-]{12,40}$/.test(r.clientId) &&
    (r.mode === "entry" || r.mode === "exit") &&
    typeof r.at === "string" &&
    !Number.isNaN(Date.parse(r.at)) &&
    typeof r.override === "boolean" &&
    typeof r.token === "string" &&
    r.token.length < 300
  );
}

/**
 * 受付端末で記録した入退校を受け取る。QRの署名を確かめ直し、読み取った時刻が行事の日でQRの有効期間内のものだけ反映する。
 * 同じ記録（clientId）を二度送っても1回だけ反映する。
 */
scan.post("/sync", async (c) => {
  const body = await readJson<{ records?: unknown }>(c);
  if (!Array.isArray(body.records) || body.records.length === 0 || body.records.length > SYNC_BATCH) {
    fail(400, "bad_request", `記録は1〜${SYNC_BATCH}件ずつ送ってください`);
  }
  const db = c.env.DB;
  const staff = c.get("staff");
  const rejected: { clientId: string; reason: string }[] = [];
  type Valid = SyncRecord & { eventId: string; slotId: string; familyId: string; paperId: string | null };
  const valid: Valid[] = [];
  const records = body.records as unknown[];
  const inList = (n: number) => Array.from({ length: n }, () => "?").join(",");

  const parsed = records.map((r) => (isSyncRecord(r) ? { r, app: parsePassToken(r.token), paper: parsePaperToken(r.token) } : null));
  const slotIds = [...new Set(parsed.flatMap((p) => (p?.app ? [p.app.slotId] : [])))];
  const paperIds = [...new Set(parsed.flatMap((p) => (p?.paper ? [p.paper.paperId] : [])))];
  const clientIds = parsed.flatMap((p) => (p ? [p.r.clientId] : []));
  const slotMap = new Map<string, { id: string; family_id: string; public_key: string | null }>();
  const paperMap = new Map<string, { id: string; event_id: string; slot_id: string; family_id: string; secret_hash: string; used_at: string | null }>();
  const eventMap = new Map<string, { id: string; date: string }>();
  const applied = new Set<string>();
  if (slotIds.length > 0) {
    const { results } = await db
      .prepare(`SELECT id, family_id, public_key FROM guardian_slots WHERE id IN (${inList(slotIds.length)})`)
      .bind(...slotIds)
      .all<{ id: string; family_id: string; public_key: string | null }>();
    for (const s of results) slotMap.set(s.id, s);
  }
  if (paperIds.length > 0) {
    const { results } = await db
      .prepare(`SELECT id, event_id, slot_id, family_id, secret_hash, used_at FROM paper_passes WHERE id IN (${inList(paperIds.length)})`)
      .bind(...paperIds)
      .all<{ id: string; event_id: string; slot_id: string; family_id: string; secret_hash: string; used_at: string | null }>();
    for (const p of results) paperMap.set(p.id, p);
  }
  const eventIds = [...new Set([...parsed.flatMap((p) => (p?.app ? [p.app.eventId] : [])), ...[...paperMap.values()].map((p) => p.event_id)])];
  if (eventIds.length > 0) {
    const ev = await db.prepare(`SELECT id, date FROM events WHERE id IN (${inList(eventIds.length)})`).bind(...eventIds).all<{ id: string; date: string }>();
    for (const e of ev.results) eventMap.set(e.id, e);
  }
  if (clientIds.length > 0) {
    const done = await db.prepare(`SELECT client_id FROM offline_records WHERE client_id IN (${inList(clientIds.length)})`).bind(...clientIds).all<{ client_id: string }>();
    for (const d of done.results) applied.add(d.client_id);
  }

  const now = Date.now();
  for (let i = 0; i < parsed.length; i++) {
    const p = parsed[i];
    if (!p) {
      rejected.push({ clientId: "", reason: "bad_record" });
      continue;
    }
    const { r, app, paper } = p;
    const at = Date.parse(r.at);
    const reject = (reason: string) => rejected.push({ clientId: r.clientId, reason });
    if (paper) {
      // 紙のQR：秘密の値を確かめる。入場は、ほかの記録で使用済みになっていれば受け付けない
      const pp = paperMap.get(paper.paperId);
      const event = pp ? eventMap.get(pp.event_id) : undefined;
      if (!pp || !event || !safeEqual(await sha256Hex(paper.secret), pp.secret_hash)) {
        reject("invalid");
        continue;
      }
      if (at > now + 5 * 60_000 || jstNow(new Date(at)).date !== event.date) {
        reject("time");
        continue;
      }
      if (r.mode === "entry" && pp.used_at && !applied.has(r.clientId)) {
        reject("used");
        continue;
      }
      valid.push({ ...r, at: new Date(at).toISOString(), eventId: event.id, slotId: pp.slot_id, familyId: pp.family_id, paperId: pp.id });
      continue;
    }
    const slot = app ? slotMap.get(app.slotId) : undefined;
    const event = app ? eventMap.get(app.eventId) : undefined;
    if (!app || !slot || !slot.public_key || !event || !(await verifyMessage(JSON.parse(slot.public_key), passMessage(app.slotId, app.eventId, app.ts), app.sig))) {
      reject("invalid");
      continue;
    }
    if (Math.abs(at / 1000 - app.ts) > SYNC_MAX_SKEW_SEC || at > now + 5 * 60_000 || jstNow(new Date(at)).date !== event.date) {
      reject("time");
      continue;
    }
    valid.push({ ...r, at: new Date(at).toISOString(), eventId: event.id, slotId: slot.id, familyId: slot.family_id, paperId: null });
  }

  if (valid.length > 0) {
    const synced = nowIso();
    const notYet = "NOT EXISTS (SELECT 1 FROM offline_records WHERE client_id = ?)";
    const stmts: D1PreparedStatement[] = [];
    for (const r of valid.sort((a, b) => a.at.localeCompare(b.at))) {
      if (r.mode === "entry") {
        // 紙のQRの入場は、まだ使われていないときだけ（同じ紙の二重の記録を防ぐ）
        const unused = r.paperId ? "AND EXISTS (SELECT 1 FROM paper_passes WHERE id = ? AND used_at IS NULL)" : "";
        const extra = r.paperId ? [r.paperId] : [];
        stmts.push(
          db.prepare(`UPDATE entries SET exited_at = ? WHERE event_id = ? AND slot_id = ? AND exited_at IS NULL AND entered_at <= ? AND ${notYet} ${unused}`)
            .bind(r.at, r.eventId, r.slotId, r.at, r.clientId, ...extra),
          db.prepare(`INSERT INTO entries (event_id, slot_id, family_id, entered_at, override, staff_id, offline, method) SELECT ?, ?, ?, ?, ?, ?, 1, ? WHERE ${notYet} ${unused}`)
            .bind(r.eventId, r.slotId, r.familyId, r.at, r.override ? 1 : 0, staff.id, r.paperId ? "paper" : "app", r.clientId, ...extra),
        );
        if (r.paperId) stmts.push(db.prepare(`UPDATE paper_passes SET used_at = ? WHERE id = ? AND used_at IS NULL AND ${notYet}`).bind(r.at, r.paperId, r.clientId));
      } else {
        stmts.push(
          db.prepare(
            `UPDATE entries SET exited_at = ? WHERE id = (
               SELECT id FROM entries WHERE event_id = ? AND slot_id = ? AND exited_at IS NULL AND entered_at <= ? ORDER BY entered_at DESC, id DESC LIMIT 1)
             AND ${notYet}`,
          ).bind(r.at, r.eventId, r.slotId, r.at, r.clientId),
        );
      }
      stmts.push(db.prepare("INSERT OR IGNORE INTO offline_records (client_id, event_id, staff_id, synced_at) VALUES (?, ?, ?, ?)").bind(r.clientId, r.eventId, staff.id, synced));
    }
    await db.batch(stmts);
  }
  await audit(c, "scan.sync", { accepted: valid.length, rejected: rejected.length });
  return c.json({ accepted: valid.map((r) => r.clientId), rejected });
});
