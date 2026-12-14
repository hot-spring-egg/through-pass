import { Hono } from "hono";
import { randomId } from "../shared/b64";
import { childLabel, sortChildren, type ChildLabel } from "../shared/labels";
import { parseReminderDays } from "../shared/notify";
import { planRenewal, type OldChild } from "../shared/renewal";
import { jstNow, schoolYearOf } from "../shared/time";
import { audit, fail, insertMany, nowIso, readJson, runBatches, type AppEnv } from "./common";
import { parseCsv } from "./csv";
import { requireFresh } from "./staff-auth";

// 年度更新ウィザード（設計書 12.3）と、年度初めの手続きの管理（12.6）。
// admin.ts から /api/admin の下に取り付ける（接続元の制限と職員の確認は admin 側で行う）。

export const yearAdmin = new Hono<AppEnv>();

const SLOTS_PER_FAMILY = 6;
const isDate = (v: unknown): v is string => typeof v === "string" && /^\d{4}-\d{2}-\d{2}$/.test(v) && !Number.isNaN(Date.parse(v));

type RenewalRow = {
  to_year: number;
  from_year: number;
  effective_date: string;
  applied_at: string;
  applied_by: string | null;
  new_family_ids: string;
  counts: string;
  status: "applied" | "finalized" | "undone";
  finalized_at: string | null;
};

// ---------------------------------------------------------------- 手続き期間

export type ProcedureSettings = { startDates: Record<string, string>; deadline: string; notifyHour: number; reminderDays: number[] };

export function validateProcedure(year: number, b: { startDates?: unknown; deadline?: unknown; notifyHour?: unknown; reminderDays?: unknown }): ProcedureSettings {
  const sd = (b.startDates ?? {}) as Record<string, unknown>;
  const startDates: Record<string, string> = {};
  for (let g = 1; g <= 6; g++) {
    const v = sd[String(g)];
    if (!isDate(v)) fail(400, "bad_procedure", `${g}年の手続き開始日（${g === 1 ? "入学式" : "始業式"}の日）を入力してください`);
    if (schoolYearOf(v) !== year) fail(400, "bad_procedure", `${g}年の手続き開始日が${year}年度の日付ではありません`);
    startDates[String(g)] = v;
  }
  if (!isDate(b.deadline)) fail(400, "bad_procedure", "手続きの締切日を入力してください");
  for (const v of Object.values(startDates)) if (v > b.deadline) fail(400, "bad_procedure", "締切日は、手続き開始日より後にしてください");
  const notifyHour = b.notifyHour === undefined ? 15 : Number(b.notifyHour);
  if (!Number.isInteger(notifyHour) || notifyHour < 0 || notifyHour > 23) fail(400, "bad_procedure", "通知の時刻は0〜23時で入力してください");
  const reminderDays = b.reminderDays === undefined ? [7, 2] : parseReminderDays(b.reminderDays);
  if (!reminderDays) fail(400, "bad_procedure", "締切前の通知日は「7,2」のように、1〜30の数字をカンマで区切って入力してください");
  return { startDates, deadline: b.deadline, notifyHour, reminderDays };
}

function procedureStatement(db: D1Database, year: number, p: ProcedureSettings): D1PreparedStatement {
  return db
    .prepare(
      `INSERT INTO procedures (school_year, start_dates, deadline, notify_hour, reminder_days, updated_at) VALUES (?, ?, ?, ?, ?, ?)
       ON CONFLICT (school_year) DO UPDATE SET start_dates = excluded.start_dates, deadline = excluded.deadline,
         notify_hour = excluded.notify_hour, reminder_days = excluded.reminder_days, updated_at = excluded.updated_at`,
    )
    .bind(year, JSON.stringify(p.startDates), p.deadline, p.notifyHour, p.reminderDays.join(","), nowIso());
}

export async function loadProcedure(db: D1Database, year: number): Promise<ProcedureSettings | null> {
  const r = await db
    .prepare("SELECT start_dates, deadline, notify_hour, reminder_days FROM procedures WHERE school_year = ?")
    .bind(year)
    .first<{ start_dates: string; deadline: string; notify_hour: number; reminder_days: string }>();
  return r ? { startDates: JSON.parse(r.start_dates), deadline: r.deadline, notifyHour: r.notify_hour, reminderDays: parseReminderDays(r.reminder_days) ?? [] } : null;
}

/** 手続き期間の初期値：始業式 4月6日・入学式 4月7日・締切 4月30日（管理画面で変更する） */
function defaultProcedure(year: number): ProcedureSettings {
  const startDates: Record<string, string> = { "1": `${year}-04-07` };
  for (let g = 2; g <= 6; g++) startDates[String(g)] = `${year}-04-06`;
  return { startDates, deadline: `${year}-04-30`, notifyHour: 15, reminderDays: [7, 2] };
}

// ---------------------------------------------------------------- 年度更新

async function oldChildren(db: D1Database, year: number): Promise<OldChild[]> {
  const { results } = await db
    .prepare("SELECT id, family_id AS familyId, grade, class, number FROM children WHERE school_year = ?")
    .bind(year)
    .all<OldChild>();
  return results;
}

async function buildPlan(db: D1Database, toYear: number, csv: unknown) {
  if (typeof csv !== "string" || csv.length > 500_000) fail(400, "bad_request", "進級名簿CSVを選んでください");
  const old = await oldChildren(db, toYear - 1);
  if (old.length === 0) fail(409, "no_old_year", `${toYear - 1}年度の児童データがありません。最初の年度は「取込」から登録してください`);
  return planRenewal(old, parseCsv(csv));
}

function summary(plan: ReturnType<typeof planRenewal>) {
  return {
    errors: plan.errors.slice(0, 100),
    moreErrors: Math.max(0, plan.errors.length - 100),
    warnings: plan.warnings.slice(0, 100),
    counts: {
      continuing: plan.continuing.length,
      newcomers: plan.newcomers.length,
      leaving: plan.leaving.length,
      continuingFamilies: plan.continuingFamilies,
      newFamilies: plan.newcomers.length,
      endingFamilies: plan.endingFamilyIds.length,
    },
    // 卒業・転出の一覧（番号だけ。確認用）
    leaving: sortChildren(plan.leaving).map(childLabel),
  };
}

function parseToYear(v: string): number {
  const y = Number(v);
  if (!Number.isInteger(y) || y < 2020 || y > 2100) fail(400, "bad_request", "年度が正しくありません");
  return y;
}

/**
 * 反映日（4月1日）を過ぎた年度更新を仕上げる：在校している子がいなくなった家族の枠を無効にし、
 * 年度更新より前に発行した未使用の登録コードを失効させる。毎日の定期処理と、管理画面を開いたときに呼ぶ。
 */
export async function finalizeDueRenewals(db: D1Database): Promise<number> {
  const today = jstNow().date;
  const { results } = await db
    .prepare("SELECT * FROM renewals WHERE status = 'applied' AND effective_date <= ?")
    .bind(today)
    .all<RenewalRow>();
  const now = nowIso();
  for (const r of results) {
    const ending = `family_id IN (SELECT family_id FROM children WHERE school_year = ?1)
                    AND family_id NOT IN (SELECT family_id FROM children WHERE school_year = ?2)`;
    await db.batch([
      db.prepare(`UPDATE guardian_slots SET status = 'disabled' WHERE status != 'disabled' AND ${ending}`).bind(r.from_year, r.to_year),
      db.prepare(`UPDATE parent_tokens SET status = 'cancelled' WHERE status IN ('open', 'requested') AND ${ending}`).bind(r.from_year, r.to_year),
      db
        .prepare("UPDATE invite_codes SET expires_at = ? WHERE used_at IS NULL AND expires_at > ? AND (issued_at IS NULL OR issued_at < ?)")
        .bind(now, now, r.applied_at),
      db.prepare("UPDATE renewals SET status = 'finalized', finalized_at = ? WHERE to_year = ? AND status = 'applied'").bind(now, r.to_year),
      db
        .prepare("INSERT INTO audit_log (staff_id, staff_label, action, detail) VALUES (NULL, '自動処理', 'renewal.finalize', ?)")
        .bind(JSON.stringify({ toYear: r.to_year })),
    ]);
  }
  return results.length;
}

yearAdmin.get("/renewal/:toYear", async (c) => {
  const db = c.env.DB;
  const toYear = parseToYear(c.req.param("toYear"));
  await finalizeDueRenewals(db);
  const r = await db.prepare("SELECT * FROM renewals WHERE to_year = ? AND status != 'undone'").bind(toYear).first<RenewalRow>();
  const count = async (y: number) =>
    (await db.prepare("SELECT COUNT(*) AS n FROM children WHERE school_year = ?").bind(y).first<{ n: number }>())?.n ?? 0;
  return c.json({
    toYear,
    fromYearChildren: await count(toYear - 1),
    toYearChildren: await count(toYear),
    renewal: r
      ? { status: r.status, effectiveDate: r.effective_date, appliedAt: r.applied_at, appliedBy: r.applied_by, finalizedAt: r.finalized_at, counts: JSON.parse(r.counts) }
      : null,
    procedure: (await loadProcedure(db, toYear)) ?? defaultProcedure(toYear),
  });
});

yearAdmin.post("/renewal/:toYear/preview", async (c) => {
  const toYear = parseToYear(c.req.param("toYear"));
  const body = await readJson<{ csv?: unknown }>(c);
  return c.json(summary(await buildPlan(c.env.DB, toYear, body.csv)));
});

yearAdmin.post("/renewal/:toYear/apply", requireFresh, async (c) => {
  const db = c.env.DB;
  const toYear = parseToYear(c.req.param("toYear"));
  const body = await readJson<{ csv?: unknown; startDates?: unknown; deadline?: unknown }>(c);
  const procedure = validateProcedure(toYear, body);
  const existing = await db.prepare("SELECT 1 FROM renewals WHERE to_year = ? AND status != 'undone'").bind(toYear).first();
  if (existing) fail(409, "already_renewed", `${toYear}年度の年度更新はすでに確定しています`);
  const has = await db.prepare("SELECT 1 FROM children WHERE school_year = ? LIMIT 1").bind(toYear).first();
  if (has) fail(409, "already_renewed", `${toYear}年度の児童データがすでにあります`);
  const plan = await buildPlan(db, toYear, body.csv);
  if (plan.errors.length > 0) return c.json({ error: "invalid", messages: plan.errors.slice(0, 100) }, 400);

  // 新1年生・転入生は1人1家族（6枠、まだ登録コードはない。カードは「カード発行」で作る）
  const newFamilies = plan.newcomers.map((n) => ({ id: randomId("f_"), ...n }));
  const slots = newFamilies.flatMap((f) => Array.from({ length: SLOTS_PER_FAMILY }, (_, i) => [randomId("s_"), f.id, i + 1]));
  const staff = c.get("staff");
  const appliedAt = nowIso();
  const s = summary(plan);
  const stmts: D1PreparedStatement[] = [
    // 先に記録を入れて、同時に2回確定されるのを防ぐ（主キーが重複する）
    db
      .prepare(
        `INSERT INTO renewals (to_year, from_year, effective_date, applied_at, applied_by, new_family_ids, counts) VALUES (?, ?, ?, ?, ?, ?, ?)
         ON CONFLICT (to_year) DO UPDATE SET from_year = excluded.from_year, effective_date = excluded.effective_date, applied_at = excluded.applied_at,
           applied_by = excluded.applied_by, new_family_ids = excluded.new_family_ids, counts = excluded.counts, status = 'applied', finalized_at = NULL
         WHERE renewals.status = 'undone'`,
      )
      .bind(toYear, toYear - 1, `${toYear}-04-01`, appliedAt, staff.label, JSON.stringify(newFamilies.map((f) => f.id)), JSON.stringify(s.counts)),
    ...insertMany(db, "families", ["id"], newFamilies.map((f) => [f.id])),
    ...insertMany(
      db,
      "children",
      ["family_id", "school_year", "grade", "class", "number", "prev_child_id"],
      [
        ...plan.continuing.map((x) => [x.familyId, toYear, x.grade, x.class, x.number, x.prevChildId]),
        ...newFamilies.map((f) => [f.id, toYear, f.grade, f.class, f.number, null]),
      ],
    ),
    ...insertMany(db, "guardian_slots", ["id", "family_id", "slot_no"], slots),
    procedureStatement(db, toYear, procedure),
  ];
  const first = await db.batch([stmts[0]]);
  if (first[0].meta.changes !== 1) fail(409, "already_renewed", `${toYear}年度の年度更新はすでに確定しています`);
  try {
    await runBatches(db, stmts.slice(1));
  } catch (e) {
    // 途中で失敗したときは、作りかけのデータを消して確定前に戻す
    await runBatches(db, undoStatements(db, toYear, newFamilies.map((f) => f.id)));
    throw e;
  }
  await audit(c, "renewal.apply", { toYear, ...s.counts });
  await finalizeDueRenewals(db);
  return c.json({ ok: true, counts: s.counts });
});

function undoStatements(db: D1Database, toYear: number, newFamilyIds: string[]): D1PreparedStatement[] {
  const ids = JSON.stringify(newFamilyIds);
  const inNew = "IN (SELECT value FROM json_each(?))";
  return [
    db.prepare(`DELETE FROM invite_codes WHERE slot_id IN (SELECT id FROM guardian_slots WHERE family_id ${inNew})`).bind(ids),
    db.prepare(`DELETE FROM guardian_slots WHERE family_id ${inNew}`).bind(ids),
    db.prepare("DELETE FROM children WHERE school_year = ?").bind(toYear),
    db.prepare(`DELETE FROM procedure_status WHERE school_year = ?`).bind(toYear),
    db.prepare(`DELETE FROM rsvps WHERE family_id ${inNew}`).bind(ids),
    db.prepare(`DELETE FROM families WHERE id ${inNew}`).bind(ids),
    db.prepare("UPDATE renewals SET status = 'undone' WHERE to_year = ?").bind(toYear),
  ];
}

/** 反映日（4月1日）より前なら、確定を取り消せる。新しい家族がまだ使い始めていないことが条件 */
yearAdmin.post("/renewal/:toYear/undo", requireFresh, async (c) => {
  const db = c.env.DB;
  const toYear = parseToYear(c.req.param("toYear"));
  await finalizeDueRenewals(db);
  const r = await db.prepare("SELECT * FROM renewals WHERE to_year = ? AND status = 'applied'").bind(toYear).first<RenewalRow>();
  if (!r) fail(409, "cannot_undo", "取り消せる年度更新がありません（反映日を過ぎたものは取り消せません）");
  const ids = JSON.parse(r.new_family_ids) as string[];
  const used = await db
    .prepare(
      `SELECT
         (SELECT COUNT(*) FROM guardian_slots WHERE status = 'active' AND family_id IN (SELECT value FROM json_each(?1))) AS active,
         (SELECT COUNT(*) FROM family_links WHERE linked_at > ?2) AS links`,
    )
    .bind(JSON.stringify(ids), r.applied_at)
    .first<{ active: number; links: number }>();
  if ((used?.active ?? 0) > 0 || (used?.links ?? 0) > 0) {
    fail(409, "cannot_undo", "新しい家族のカードですでに登録や兄弟姉妹の結びつけが行われているため、取り消せません");
  }
  await runBatches(db, undoStatements(db, toYear, ids));
  await audit(c, "renewal.undo", { toYear });
  return c.json({ ok: true });
});

// ---------------------------------------------------------------- 年度初めの手続き（学級ごとの完了状況）

type FamilyState = "unregistered" | "pending" | "later" | "done";

async function procedureFamilies(db: D1Database, year: number) {
  const [kids, active, status] = await Promise.all([
    db.prepare("SELECT family_id, grade, class, number FROM children WHERE school_year = ?").bind(year).all<ChildLabel & { family_id: string }>(),
    db
      .prepare("SELECT DISTINCT family_id FROM guardian_slots WHERE status = 'active' AND family_id IN (SELECT family_id FROM children WHERE school_year = ?)")
      .bind(year)
      .all<{ family_id: string }>(),
    db.prepare("SELECT family_id, done_at, sibling_later FROM procedure_status WHERE school_year = ?").bind(year).all<{ family_id: string; done_at: string | null; sibling_later: number }>(),
  ]);
  const activeSet = new Set(active.results.map((r) => r.family_id));
  const statusOf = new Map(status.results.map((r) => [r.family_id, r]));
  const families = new Map<string, ChildLabel[]>();
  for (const k of kids.results) families.set(k.family_id, [...(families.get(k.family_id) ?? []), k]);
  const state = (familyId: string): FamilyState => {
    const s = statusOf.get(familyId);
    if (s?.done_at) return "done";
    if (!activeSet.has(familyId)) return "unregistered";
    return s?.sibling_later ? "later" : "pending";
  };
  return { kids: kids.results, families, state };
}

const classKey = (c: { grade: number; class: string }) => `${c.grade}|${c.class}`;

yearAdmin.get("/procedures/:year", async (c) => {
  const db = c.env.DB;
  const year = parseToYear(c.req.param("year"));
  const settings = await loadProcedure(db, year);
  const { kids, state } = await procedureFamilies(db, year);
  // 兄弟姉妹がいる家族は、それぞれの子の学級で数える
  type Row = { grade: number; class: string; families: number; done: number; later: number; pending: number; unregistered: number };
  const rows = new Map<string, Row>();
  const seen = new Set<string>();
  for (const k of kids) {
    const key = classKey(k);
    if (seen.has(`${key}|${k.family_id}`)) continue;
    seen.add(`${key}|${k.family_id}`);
    const r = rows.get(key) ?? { grade: k.grade, class: k.class, families: 0, done: 0, later: 0, pending: 0, unregistered: 0 };
    r.families++;
    r[state(k.family_id)]++;
    rows.set(key, r);
  }
  const classes = [...rows.values()].sort((a, b) => a.grade - b.grade || a.class.localeCompare(b.class, "ja", { numeric: true }));
  const total = classes.reduce(
    (t, r) => ({ families: t.families + r.families, done: t.done + r.done }),
    { families: 0, done: 0 },
  );
  // 家族の数（兄弟姉妹を重ねて数えない）
  const allFamilies = new Set(kids.map((k) => k.family_id));
  const doneFamilies = [...allFamilies].filter((f) => state(f) === "done").length;
  // 通知を受け取れる家族の数
  const push = await db
    .prepare(
      `SELECT COUNT(DISTINCT s.family_id) AS families FROM push_subscriptions p JOIN guardian_slots s ON s.id = p.slot_id
        WHERE s.status = 'active' AND s.family_id IN (SELECT family_id FROM children WHERE school_year = ?)`,
    )
    .bind(year)
    .first<{ families: number }>();
  const { results: runs } = await db
    .prepare("SELECT kind, run_date, devices FROM push_runs WHERE run_date >= ? ORDER BY run_date DESC, kind LIMIT 20")
    .bind(`${year}-04-01`)
    .all<{ kind: string; run_date: string; devices: number }>();
  return c.json({
    year,
    settings: settings ?? defaultProcedure(year),
    saved: !!settings,
    classes,
    total,
    families: allFamilies.size,
    doneFamilies,
    push: { enabled: !!(c.env.VAPID_PUBLIC_KEY && c.env.VAPID_PRIVATE_KEY), families: push?.families ?? 0, runs },
  });
});

yearAdmin.put("/procedures/:year", async (c) => {
  const year = parseToYear(c.req.param("year"));
  const p = validateProcedure(year, await readJson(c));
  await procedureStatement(c.env.DB, year, p).run();
  await audit(c, "procedure.update", { year, ...p });
  return c.json({ ok: true, settings: p });
});

/** 学級の未完了の家族（番号だけ。担任に渡す印刷用） */
yearAdmin.get("/procedures/:year/unfinished", async (c) => {
  const db = c.env.DB;
  const year = parseToYear(c.req.param("year"));
  const grade = Number(c.req.query("grade"));
  const klass = c.req.query("class") ?? "";
  const { kids, families, state } = await procedureFamilies(db, year);
  const list = kids
    .filter((k) => k.grade === grade && k.class === klass)
    .sort((a, b) => a.number - b.number)
    .map((k) => {
      const siblings = sortChildren(families.get(k.family_id) ?? []).filter((s) => !(s.grade === k.grade && s.class === k.class && s.number === k.number));
      return { child: childLabel(k), siblings: siblings.map(childLabel), state: state(k.family_id) };
    })
    .filter((r) => r.state !== "done");
  await audit(c, "procedure.print", { year, grade, class: klass });
  return c.json({ year, grade, class: klass, list });
});
