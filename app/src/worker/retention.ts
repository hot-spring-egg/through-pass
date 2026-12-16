import { Hono } from "hono";
import { jstNow, retentionCutoff } from "../shared/time";
import { audit, fail, readJson, type AppEnv, type Env } from "./common";
import { requireFresh } from "./staff-auth";

// データの保持（設計書 10章）
// 入校記録（と、その行事の事前申込・紙のQR・送信済みの記録のID）は、年度末から決めた年数がたったら消す。行事そのもの（名前・日付）は残す。

export const RETENTION_KEY = "entry_retention_years";
const DEVICE_KEEP_DAYS = 400;

export async function retentionYears(db: D1Database): Promise<number> {
  const r = await db.prepare("SELECT value FROM settings WHERE key = ?").bind(RETENTION_KEY).first<{ value: string }>();
  const n = Number(r?.value ?? 1);
  return Number.isInteger(n) && n >= 1 && n <= 5 ? n : 1;
}

const OLD_EVENTS = "SELECT id FROM events WHERE date < ?";

/** 保存期間を過ぎた記録を消す（定期処理から呼ぶ。消すものがなければ何もしない） */
export async function purgeExpired(env: Env): Promise<{ entries: number; rsvps: number; papers: number }> {
  const db = env.DB;
  const cutoff = retentionCutoff(jstNow().date, await retentionYears(db));
  const deviceCutoff = new Date(Date.now() - DEVICE_KEEP_DAYS * 86400_000).toISOString();
  const r = await db.batch([
    db.prepare(`DELETE FROM entries WHERE event_id IN (${OLD_EVENTS})`).bind(cutoff),
    db.prepare(`DELETE FROM rsvps WHERE event_id IN (${OLD_EVENTS})`).bind(cutoff),
    db.prepare(`DELETE FROM paper_passes WHERE event_id IN (${OLD_EVENTS})`).bind(cutoff),
    db.prepare(`DELETE FROM offline_records WHERE event_id IN (${OLD_EVENTS})`).bind(cutoff),
    db.prepare(`DELETE FROM scan_pending WHERE event_id IN (${OLD_EVENTS})`).bind(cutoff),
    // 400日使っていない職員の端末（クッキーの期限も切れている）
    db.prepare("DELETE FROM staff_devices WHERE last_seen < ?").bind(deviceCutoff),
  ]);
  const counts = { entries: r[0].meta.changes, rsvps: r[1].meta.changes, papers: r[2].meta.changes };
  if (counts.entries + counts.rsvps + counts.papers > 0) {
    await db.prepare("INSERT INTO audit_log (staff_id, staff_label, action, detail) VALUES (NULL, '自動処理', 'retention.purge', ?)")
      .bind(JSON.stringify({ before: cutoff, ...counts }))
      .run();
  }
  return counts;
}

export const retentionAdmin = new Hono<AppEnv>();

retentionAdmin.get("/settings/retention", async (c) => {
  const db = c.env.DB;
  const years = await retentionYears(db);
  const cutoff = retentionCutoff(jstNow().date, years);
  const oldest = await db
    .prepare("SELECT MIN(ev.date) AS d FROM entries en JOIN events ev ON ev.id = en.event_id")
    .first<{ d: string | null }>();
  return c.json({ years, cutoff, oldest: oldest?.d ?? null });
});

retentionAdmin.put("/settings/retention", requireFresh, async (c) => {
  const body = await readJson<{ years?: unknown }>(c);
  const years = body.years;
  if (typeof years !== "number" || !Number.isInteger(years) || years < 1 || years > 5) fail(400, "bad_request", "保存期間は1〜5年で選んでください");
  await c.env.DB.prepare("INSERT INTO settings (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value").bind(RETENTION_KEY, String(years)).run();
  await audit(c, "settings.retention", { years });
  return c.json({ years, cutoff: retentionCutoff(jstNow().date, years) });
});
