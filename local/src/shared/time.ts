// 学校の時刻はすべて日本時間（UTC+9、夏時間なし）で扱う。
const JST_OFFSET_MS = 9 * 60 * 60 * 1000;

export type JstNow = { date: string; minutes: number; hhmm: string };

export function jstNow(at: Date = new Date()): JstNow {
  const j = new Date(at.getTime() + JST_OFFSET_MS);
  const date = j.toISOString().slice(0, 10);
  const h = j.getUTCHours();
  const m = j.getUTCMinutes();
  return { date, minutes: h * 60 + m, hhmm: `${pad(h)}:${pad(m)}` };
}

export function toMinutes(hhmm: string): number {
  const m = /^(\d{1,2}):(\d{2})$/.exec(hhmm);
  if (!m) throw new Error(`時刻の形式が正しくありません: ${hhmm}`);
  const h = Number(m[1]);
  const mi = Number(m[2]);
  if (h > 23 || mi > 59) throw new Error(`時刻の形式が正しくありません: ${hhmm}`);
  return h * 60 + mi;
}

export function isHhmm(v: unknown): v is string {
  if (typeof v !== "string") return false;
  try {
    toMinutes(v);
    return true;
  } catch {
    return false;
  }
}

/** 年度（4月始まり）。date は YYYY-MM-DD */
export function schoolYearOf(date: string): number {
  const [y, m] = date.split("-").map(Number);
  return m >= 4 ? y : y - 1;
}

/** ISO 文字列を日本時間の HH:MM にする */
export function isoToJstHhmm(iso: string): string {
  return jstNow(new Date(iso)).hhmm;
}

function pad(n: number): string {
  return String(n).padStart(2, "0");
}

/** 日本時間の日時「YYYY-MM-DDTHH:MM」（申込の締切などに使う。文字列のまま大小を比べられる） */
export function jstStamp(n: JstNow = jstNow()): string {
  return `${n.date}T${n.hhmm}`;
}

export function isJstStamp(v: unknown): v is string {
  if (typeof v !== "string") return false;
  const m = /^(\d{4}-\d{2}-\d{2})T(\d{2}:\d{2})$/.exec(v);
  return !!m && !Number.isNaN(Date.parse(m[1])) && isHhmm(m[2]);
}

const WEEKDAYS = ["日", "月", "火", "水", "木", "金", "土"];

/** 「6月7日（月）」 */
export function formatJpDate(date: string): string {
  const d = new Date(`${date}T00:00:00Z`);
  return `${d.getUTCMonth() + 1}月${d.getUTCDate()}日（${WEEKDAYS[d.getUTCDay()]}）`;
}

/**
 * 入校記録の保存期間：年度末から years 年たった年度の記録を消す。
 * この日より前の行事の記録が対象（例：今日が2027年4月1日、1年 → 2026-04-01 より前＝2025年度以前）
 */
export function retentionCutoff(today: string, years: number): string {
  return `${schoolYearOf(today) - years}-04-01`;
}

/** 「2027年4月30日」 */
export function formatYmd(date: string): string {
  const [y, m, d] = date.split("-").map(Number);
  return `${y}年${m}月${d}日`;
}

/** 日本時間の YYYY-MM-DD を秒（その日の0時）にする */
export function jstDateToSec(date: string): number {
  return Math.floor((Date.parse(`${date}T00:00:00Z`) - JST_OFFSET_MS) / 1000);
}

/** 秒 → 日本時間の「YYYY-MM-DD HH:MM」 */
export function secToJst(sec: number): string {
  const n = jstNow(new Date(sec * 1000));
  return `${n.date} ${n.hhmm}`;
}
