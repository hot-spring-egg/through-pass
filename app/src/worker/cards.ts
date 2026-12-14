import { Hono } from "hono";
import { childLabel, sortChildren, type ChildLabel } from "../shared/labels";
import { jstNow } from "../shared/time";
import { audit, fail, insertMany, nowIso, readJson, runBatches, type AppEnv } from "./common";
import { parseCsv } from "./csv";
import { loadProcedure } from "./renewal";
import { planRoster } from "../shared/renewal";
import { randomId } from "../shared/b64";
import { requireFresh } from "./staff-auth";

// 登録カードの発行（設計書 12.3 ④）。
// 登録コードは管理者のブラウザの中で作り、サーバーにはハッシュだけを送る。コードの平文はサーバーに残らない。

export const cardsAdmin = new Hono<AppEnv>();

const MAX_SLOT_NO = 6;
const MAX_CODES_PER_REQUEST = 2000;

type Target = { familyId: string; deliverTo: string; grade: number; class: string; number: number; siblings: string[]; slots: { slotId: string; slotNo: number }[] };

/**
 * カードが必要な家族：今年度の児童がいて、登録済みの枠が1つもなく、使える登録コードも残っていない家族
 * （新1年生・転入生、前年度に登録しないままコードが失効した家族）。登録済みの枠がある家族は、アプリの「家族を追加」を使う。
 * familyId を指定したときは再発行：その家族の未登録の枠と、鍵が無効になった枠（reset=true）を対象にする。
 */
async function targets(db: D1Database, year: number, familyId?: string, reset = false): Promise<Target[]> {
  const now = nowIso();
  const kidsSql = familyId
    ? "SELECT family_id, grade, class, number FROM children WHERE school_year = ? AND family_id = ?"
    : `SELECT family_id, grade, class, number FROM children WHERE school_year = ?1
         AND family_id NOT IN (SELECT family_id FROM guardian_slots WHERE status = 'active')
         AND family_id NOT IN (SELECT s.family_id FROM guardian_slots s JOIN invite_codes i ON i.slot_id = s.id WHERE i.used_at IS NULL AND i.expires_at > ?2)`;
  const kids = await db
    .prepare(kidsSql)
    .bind(year, familyId ?? now)
    .all<ChildLabel & { family_id: string }>();
  const families = new Map<string, ChildLabel[]>();
  for (const k of kids.results) families.set(k.family_id, [...(families.get(k.family_id) ?? []), k]);
  if (families.size === 0) return [];
  const statuses = reset ? "('unregistered', 'disabled')" : "('unregistered')";
  const slots = new Map<string, { slotId: string; slotNo: number }[]>();
  const ids = [...families.keys()];
  for (let i = 0; i < ids.length; i += 90) {
    const chunk = ids.slice(i, i + 90);
    const r = await db
      .prepare(
        `SELECT id, family_id, slot_no FROM guardian_slots WHERE slot_no <= ${MAX_SLOT_NO} AND status IN ${statuses}
           AND family_id IN (${chunk.map(() => "?").join(",")}) ORDER BY slot_no`,
      )
      .bind(...chunk)
      .all<{ id: string; family_id: string; slot_no: number }>();
    for (const s of r.results) slots.set(s.family_id, [...(slots.get(s.family_id) ?? []), { slotId: s.id, slotNo: s.slot_no }]);
  }
  const out: Target[] = [];
  for (const [fid, children] of families) {
    const sorted = sortChildren(children);
    const top = sorted[0]; // カードは在校している最上級の子に配る
    const s = slots.get(fid) ?? [];
    if (s.length === 0) continue;
    out.push({ familyId: fid, deliverTo: childLabel(top), grade: top.grade, class: top.class, number: top.number, siblings: sorted.slice(1).map(childLabel), slots: s });
  }
  return out.sort((a, b) => a.grade - b.grade || a.class.localeCompare(b.class, "ja", { numeric: true }) || a.number - b.number);
}

/** 有効期限の初期値：手続きの締切がこれからなら締切、それ以外は30日後 */
async function defaultExpiry(db: D1Database, year: number): Promise<string> {
  const today = jstNow().date;
  const p = await loadProcedure(db, year);
  if (p && p.deadline >= today) return p.deadline;
  return jstNow(new Date(Date.now() + 30 * 86400_000)).date;
}

cardsAdmin.get("/cards/candidates", async (c) => {
  const year = Number(c.req.query("year"));
  if (!Number.isInteger(year)) fail(400, "bad_request", "年度を指定してください");
  const list = await targets(c.env.DB, year);
  const classes = new Map<string, { grade: number; class: string; families: number; cards: number }>();
  for (const t of list) {
    const key = `${t.grade}|${t.class}`;
    const r = classes.get(key) ?? { grade: t.grade, class: t.class, families: 0, cards: 0 };
    r.families++;
    r.cards += t.slots.length;
    classes.set(key, r);
  }
  return c.json({ year, classes: [...classes.values()], defaultExpiry: await defaultExpiry(c.env.DB, year) });
});

/** 発行する枠の一覧（ブラウザはこの枠ごとにコードを作る） */
cardsAdmin.post("/cards/targets", async (c) => {
  const b = await readJson<{ year?: unknown; classes?: unknown; familyId?: unknown; reset?: unknown }>(c);
  const year = Number(b.year);
  if (!Number.isInteger(year)) fail(400, "bad_request", "年度を指定してください");
  if (typeof b.familyId === "string") {
    const list = await targets(c.env.DB, year, b.familyId, b.reset === true);
    if (list.length === 0) fail(404, "no_slot", "再発行できる家族枠がありません（登録済みの枠は、無効にしてから再発行してください）");
    return c.json({ targets: list });
  }
  const wanted = new Set((Array.isArray(b.classes) ? b.classes : []).map(String));
  const list = (await targets(c.env.DB, year)).filter((t) => wanted.has(`${t.grade}|${t.class}`));
  return c.json({ targets: list });
});

/** 発行：ブラウザで作ったコードのハッシュを登録する。前に発行した未使用のコードは失効させる */
cardsAdmin.post("/cards/issue", requireFresh, async (c) => {
  const db = c.env.DB;
  const b = await readJson<{ expires?: unknown; codes?: unknown; reset?: unknown; label?: unknown }>(c);
  if (typeof b.expires !== "string" || !/^\d{4}-\d{2}-\d{2}$/.test(b.expires) || Number.isNaN(Date.parse(b.expires))) {
    fail(400, "bad_request", "有効期限を入力してください");
  }
  const today = jstNow().date;
  if (b.expires < today) fail(400, "bad_request", "有効期限は今日以降にしてください");
  const codes = Array.isArray(b.codes) ? (b.codes as { slotId?: unknown; codeHash?: unknown }[]) : [];
  if (codes.length === 0 || codes.length > MAX_CODES_PER_REQUEST) fail(400, "bad_request", `1回に発行できるのは${MAX_CODES_PER_REQUEST}枚までです`);
  const seen = new Set<string>();
  for (const x of codes) {
    if (typeof x.slotId !== "string" || !/^s_[a-z0-9]{16}$/.test(x.slotId) || typeof x.codeHash !== "string" || !/^[0-9a-f]{64}$/.test(x.codeHash)) {
      fail(400, "bad_request", "発行データの形式が正しくありません");
    }
    if (seen.has(x.slotId)) fail(400, "bad_request", "同じ家族枠が2回含まれています");
    seen.add(x.slotId);
  }
  const slotIds = codes.map((x) => x.slotId as string);
  // 対象の枠が発行できる状態か確かめる
  const allowed = b.reset === true ? ["unregistered", "disabled"] : ["unregistered"];
  for (let i = 0; i < slotIds.length; i += 90) {
    const chunk = slotIds.slice(i, i + 90);
    const r = await db
      .prepare(`SELECT id, status, slot_no FROM guardian_slots WHERE id IN (${chunk.map(() => "?").join(",")})`)
      .bind(...chunk)
      .all<{ id: string; status: string; slot_no: number }>();
    if (r.results.length !== chunk.length) fail(404, "no_slot", "見つからない家族枠があります。画面を開き直してください");
    if (r.results.some((s) => !allowed.includes(s.status) || s.slot_no > MAX_SLOT_NO)) {
      fail(409, "slot_changed", "発行の間に登録された家族枠があります。画面を開き直してください");
    }
  }
  const now = nowIso();
  const expiresAt = new Date(`${b.expires}T23:59:59+09:00`).toISOString();
  const ids = JSON.stringify(slotIds);
  const stmts: D1PreparedStatement[] = [
    db.prepare("UPDATE invite_codes SET expires_at = ? WHERE used_at IS NULL AND expires_at > ? AND slot_id IN (SELECT value FROM json_each(?))").bind(now, now, ids),
  ];
  if (b.reset === true) {
    // 鍵が無効になった枠を、新しいカードで登録し直せるようにする
    stmts.push(
      db
        .prepare("UPDATE guardian_slots SET status = 'unregistered', public_key = NULL, registered_at = NULL WHERE status = 'disabled' AND id IN (SELECT value FROM json_each(?))")
        .bind(ids),
    );
  }
  stmts.push(...insertMany(db, "invite_codes", ["code_hash", "slot_id", "expires_at", "issued_at"], codes.map((x) => [x.codeHash, x.slotId, expiresAt, now])));
  await runBatches(db, stmts);
  const label = typeof b.label === "string" ? b.label.slice(0, 200) : "";
  await audit(c, b.reset === true ? "cards.reissue" : "cards.issue", { cards: codes.length, expires: b.expires, target: label });
  return c.json({ ok: true, issued: codes.length, expiresAt });
});

/**
 * 初年度：名簿CSV（年,組,番号,兄弟グループ。氏名は入れない）から家族・児童・6枠を作る。
 * カードは続けて「カード発行」で作る（tools/issue_cards を使わずに始められる）。
 */
cardsAdmin.post("/roster", requireFresh, async (c) => {
  const db = c.env.DB;
  const b = await readJson<{ year?: unknown; csv?: unknown; dryRun?: unknown }>(c);
  const year = Number(b.year);
  if (!Number.isInteger(year) || year < 2020 || year > 2100) fail(400, "bad_request", "年度を入力してください");
  if (typeof b.csv !== "string" || b.csv.length > 500_000) fail(400, "bad_request", "名簿CSVを選んでください");
  const plan = planRoster(parseCsv(b.csv));
  if (plan.errors.length > 0) return c.json({ error: "invalid", messages: plan.errors.slice(0, 100) }, 400);
  const has = await db.prepare("SELECT 1 FROM children WHERE school_year = ? LIMIT 1").bind(year).first();
  if (has) fail(409, "year_exists", `${year}年度の児童データがすでにあります。2年目からは「年度更新」を使ってください`);
  const children = plan.families.reduce((n, f) => n + f.length, 0);
  if (b.dryRun === true) return c.json({ ok: true, families: plan.families.length, children });
  const fams = plan.families.map((members) => ({ id: randomId("f_"), members }));
  await runBatches(db, [
    ...insertMany(db, "families", ["id"], fams.map((f) => [f.id])),
    ...insertMany(db, "children", ["family_id", "school_year", "grade", "class", "number"], fams.flatMap((f) => f.members.map((m) => [f.id, year, m.grade, m.class, m.number]))),
    ...insertMany(db, "guardian_slots", ["id", "family_id", "slot_no"], fams.flatMap((f) => Array.from({ length: MAX_SLOT_NO }, (_, i) => [randomId("s_"), f.id, i + 1]))),
  ]);
  await audit(c, "import.roster", { year, families: fams.length, children });
  return c.json({ ok: true, families: fams.length, children });
});
