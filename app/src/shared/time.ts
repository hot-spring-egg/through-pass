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
