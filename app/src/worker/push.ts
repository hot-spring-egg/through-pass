import { Hono } from "hono";
import { fromB64url } from "../shared/b64";
import { planProcedureNotifications, type FamilyProcedure } from "../shared/notify";
import { jstNow, schoolYearOf } from "../shared/time";
import { fail, insertMany, nowIso, runBatches, type Env } from "./common";
import { deviceAuth, type ParentEnv } from "./parent";
import { loadProcedure } from "./renewal";
import { isPushEndpoint, sendPush, type VapidKeys } from "./webpush";

// プッシュ通知（設計書 12.6）：保護者が許可した端末にだけ、共通の文面のお知らせを送る

export const push = new Hono<ParentEnv>();

const SEND_PER_RUN = 300; // 1回の定期処理で送る数（Workers の外部への接続数の上限より少なく）
const MAX_ATTEMPTS = 3;

export function vapidKeys(env: Env): VapidKeys | null {
  if (!env.VAPID_PUBLIC_KEY || !env.VAPID_PRIVATE_KEY) return null;
  return { publicKey: env.VAPID_PUBLIC_KEY, privateKey: env.VAPID_PRIVATE_KEY, subject: env.VAPID_SUBJECT || "mailto:noreply@example.invalid" };
}

/** 通知用の公開鍵（未設定なら通知は使えない） */
push.get("/push/key", (c) => c.json({ publicKey: vapidKeys(c.env) ? c.env.VAPID_PUBLIC_KEY : null }));

/** この端末の通知の宛先を登録する（家族枠ごとに1つ） */
push.post("/push/subscribe", deviceAuth, async (c) => {
  if (!vapidKeys(c.env)) fail(409, "push_disabled", "この学校では通知を使っていません");
  const slot = c.get("slot");
  const b = c.get("body") as { endpoint?: unknown; keys?: { p256dh?: unknown; auth?: unknown } };
  const p256dh = b.keys?.p256dh;
  const auth = b.keys?.auth;
  if (!isPushEndpoint(b.endpoint) || typeof p256dh !== "string" || typeof auth !== "string") fail(400, "bad_request", "通知の登録データが正しくありません");
  try {
    if (fromB64url(p256dh).length !== 65 || fromB64url(auth).length !== 16) throw new Error();
  } catch {
    fail(400, "bad_request", "通知の登録データが正しくありません");
  }
  await c.env.DB
    .prepare(
      `INSERT INTO push_subscriptions (slot_id, endpoint, p256dh, auth, created_at) VALUES (?, ?, ?, ?, ?)
       ON CONFLICT (slot_id) DO UPDATE SET endpoint = excluded.endpoint, p256dh = excluded.p256dh, auth = excluded.auth, created_at = excluded.created_at`,
    )
    .bind(slot.id, b.endpoint, p256dh, auth, nowIso())
    .run();
  return c.json({ ok: true });
});

push.post("/push/unsubscribe", deviceAuth, async (c) => {
  await c.env.DB.prepare("DELETE FROM push_subscriptions WHERE slot_id = ?").bind(c.get("slot").id).run();
  return c.json({ ok: true });
});

push.get("/push/status", deviceAuth, async (c) => {
  const r = await c.env.DB.prepare("SELECT endpoint FROM push_subscriptions WHERE slot_id = ?").bind(c.get("slot").id).first<{ endpoint: string }>();
  return c.json({ enabled: !!vapidKeys(c.env), subscribed: !!r, endpoint: r?.endpoint ?? null });
});

/** 家族枠の端末が変わった・解除されたときに、古い端末の宛先を消す */
export function deleteSubscription(db: D1Database, slotId: string): D1PreparedStatement {
  return db.prepare("DELETE FROM push_subscriptions WHERE slot_id = ?").bind(slotId);
}

// ---------------------------------------------------------------- 定期処理

/** 今日の通知を作って、送る予定に入れる（同じ通知は1日1回まで） */
export async function planToday(env: Env): Promise<void> {
  const db = env.DB;
  const now = jstNow();
  const year = schoolYearOf(now.date);
  const p = await loadProcedure(db, year);
  if (!p) return;
  const [kids, status] = await Promise.all([
    db.prepare("SELECT family_id, grade FROM children WHERE school_year = ?").bind(year).all<{ family_id: string; grade: number }>(),
    db.prepare("SELECT family_id, done_at, sibling_later FROM procedure_status WHERE school_year = ?").bind(year).all<{ family_id: string; done_at: string | null; sibling_later: number }>(),
  ]);
  const st = new Map(status.results.map((r) => [r.family_id, r]));
  const fams = new Map<string, FamilyProcedure>();
  for (const k of kids.results) {
    const f = fams.get(k.family_id) ?? { familyId: k.family_id, grades: [], done: !!st.get(k.family_id)?.done_at, later: st.get(k.family_id)?.sibling_later === 1 };
    f.grades.push(k.grade);
    fams.set(k.family_id, f);
  }
  const plans = planProcedureNotifications(now.date, Math.floor(now.minutes / 60), p, [...fams.values()]);
  for (const plan of plans) {
    const claimed = await db.prepare("INSERT OR IGNORE INTO push_runs (kind, run_date, created_at) VALUES (?, ?, ?)").bind(plan.kind, now.date, nowIso()).run();
    if (claimed.meta.changes !== 1) continue; // 今日はもう作った
    const slots: string[] = [];
    for (let i = 0; i < plan.familyIds.length; i += 90) {
      const chunk = plan.familyIds.slice(i, i + 90);
      const r = await db
        .prepare(
          `SELECT s.id FROM guardian_slots s JOIN push_subscriptions p ON p.slot_id = s.id
            WHERE s.status = 'active' AND s.family_id IN (${chunk.map(() => "?").join(",")})`,
        )
        .bind(...chunk)
        .all<{ id: string }>();
      slots.push(...r.results.map((x) => x.id));
    }
    const message = JSON.stringify({ title: "来校パス", body: plan.message, url: "/" });
    const created = nowIso();
    await runBatches(db, [
      ...insertMany(db, "push_queue", ["slot_id", "kind", "message", "created_at"], slots.map((s) => [s, plan.kind, message, created])),
      db.prepare("UPDATE push_runs SET devices = ? WHERE kind = ? AND run_date = ?").bind(slots.length, plan.kind, now.date),
      db
        .prepare("INSERT INTO audit_log (staff_id, staff_label, action, detail) VALUES (NULL, '自動処理', 'push.plan', ?)")
        .bind(JSON.stringify({ kind: plan.kind, families: plan.familyIds.length, devices: slots.length })),
    ]);
  }
}

/** 送る予定の通知を少しずつ送る */
export async function drainQueue(env: Env, limit = SEND_PER_RUN): Promise<{ sent: number; gone: number; failed: number }> {
  const keys = vapidKeys(env);
  const out = { sent: 0, gone: 0, failed: 0 };
  if (!keys) return out;
  const db = env.DB;
  const { results } = await db
    .prepare(
      `SELECT q.id, q.slot_id, q.message, q.attempts, p.endpoint, p.p256dh, p.auth FROM push_queue q
         LEFT JOIN push_subscriptions p ON p.slot_id = q.slot_id ORDER BY q.id LIMIT ?`,
    )
    .bind(limit)
    .all<{ id: number; slot_id: string; message: string; attempts: number; endpoint: string | null; p256dh: string; auth: string }>();
  const done: number[] = [];
  const retry: number[] = [];
  const gone: string[] = [];
  // 少しずつ並べて送る
  for (let i = 0; i < results.length; i += 6) {
    await Promise.all(
      results.slice(i, i + 6).map(async (q) => {
        if (!q.endpoint) {
          done.push(q.id);
          return;
        }
        const r = await sendPush({ endpoint: q.endpoint, p256dh: q.p256dh, auth: q.auth }, JSON.parse(q.message), keys);
        if (r === "ok") {
          out.sent++;
          done.push(q.id);
        } else if (r === "gone") {
          out.gone++;
          done.push(q.id);
          gone.push(q.slot_id);
        } else if (q.attempts + 1 >= MAX_ATTEMPTS) {
          out.failed++;
          done.push(q.id);
        } else retry.push(q.id);
      }),
    );
  }
  const now = nowIso();
  await runBatches(db, [
    db.prepare("DELETE FROM push_queue WHERE id IN (SELECT value FROM json_each(?))").bind(JSON.stringify(done)),
    db.prepare("UPDATE push_queue SET attempts = attempts + 1 WHERE id IN (SELECT value FROM json_each(?))").bind(JSON.stringify(retry)),
    db.prepare("DELETE FROM push_subscriptions WHERE slot_id IN (SELECT value FROM json_each(?))").bind(JSON.stringify(gone)),
    db.prepare("UPDATE push_subscriptions SET last_sent_at = ? WHERE slot_id IN (SELECT value FROM json_each(?))").bind(now, JSON.stringify(results.filter((q) => done.includes(q.id)).map((q) => q.slot_id))),
  ]);
  return out;
}

/** 通知を受け取れる家族の数（管理画面） */
export async function pushStats(db: D1Database, year: number): Promise<{ families: number; devices: number }> {
  const r = await db
    .prepare(
      `SELECT COUNT(DISTINCT s.family_id) AS families, COUNT(*) AS devices FROM push_subscriptions p JOIN guardian_slots s ON s.id = p.slot_id
        WHERE s.status = 'active' AND s.family_id IN (SELECT family_id FROM children WHERE school_year = ?)`,
    )
    .bind(year)
    .first<{ families: number; devices: number }>();
  return { families: r?.families ?? 0, devices: r?.devices ?? 0 };
}
