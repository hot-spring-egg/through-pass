import { isClass, isGrade, isGuardianSlot, isNumber, type Seat } from "./roster";
import { isHhmm, schoolYearOf, toMinutes } from "./time";
import { MAX_GUARDIANS_PER_CHILD } from "../school";

// 行事の設定。管理画面で作り、学校の鍵で署名して受付の端末に読み込ませる。

/** 対象。grade が null なら全校、class が null なら学年全体 */
export type Target = { grade: number | null; class: number | null };

export type TimeWindow = {
  label: string;
  open: string; // 入場開始 HH:MM
  close: string | null; // 入場の受付終了（null なら退場時刻まで）
  exit: string; // 退場時刻
  targets: Target[];
};

/** 無効にしたカード：この年度・番号・保護者（0 は全員）の、before（秒）より前に発行したもの */
export type Revocation = Seat & { year: number; slot: number; before: number };

export type EventConfig = {
  v: 1;
  id: string;
  name: string;
  date: string; // YYYY-MM-DD
  maxPerChild: number | null; // 1人の子につき入場できる保護者の数
  allowReentry: boolean;
  windows: TimeWindow[];
  revoked: Revocation[];
  madeAt: number; // 設定を作った時刻（秒）。新しい方を使う
};

export function eventYear(e: Pick<EventConfig, "date">): number {
  return schoolYearOf(e.date);
}

export function targetLabel(t: Target): string {
  if (t.grade === null) return "全校";
  return t.class === null ? `${t.grade}年` : `${t.grade}年${t.class}組`;
}

/** 署名する形（短くするため、無効にしたカードは配列にする） */
export function eventToJson(e: EventConfig): string {
  return JSON.stringify({
    v: 1,
    id: e.id,
    name: e.name,
    date: e.date,
    max: e.maxPerChild,
    re: e.allowReentry ? 1 : 0,
    w: e.windows.map((w) => [w.label, w.open, w.close, w.exit, w.targets.map((t) => [t.grade ?? 0, t.class ?? 0])]),
    r: e.revoked.map((r) => [r.year, r.grade, r.class, r.number, r.slot, r.before]),
    at: e.madeAt,
  });
}

export function eventFromJson(text: string): EventConfig | null {
  try {
    const o = JSON.parse(text);
    if (o?.v !== 1) return null;
    const e: EventConfig = {
      v: 1,
      id: o.id,
      name: o.name,
      date: o.date,
      maxPerChild: o.max ?? null,
      allowReentry: o.re === 1,
      windows: (o.w as unknown[][]).map((w) => ({
        label: w[0] as string,
        open: w[1] as string,
        close: (w[2] as string | null) ?? null,
        exit: w[3] as string,
        targets: (w[4] as number[][]).map(([g, c]) => ({ grade: g || null, class: c || null })),
      })),
      revoked: (o.r as number[][]).map(([year, grade, cls, number, slot, before]) => ({ year, grade, class: cls, number, slot, before })),
      madeAt: o.at,
    };
    return validateEvent(e) ? null : e;
  } catch {
    return null;
  }
}

/** 正しくなければ、理由を返す */
export function validateEvent(e: EventConfig): string | null {
  if (typeof e.id !== "string" || !/^[a-z0-9]{4,32}$/.test(e.id)) return "行事のIDが正しくありません";
  if (typeof e.name !== "string" || !e.name.trim() || e.name.length > 60) return "行事の名前を入れてください（60文字まで）";
  if (typeof e.date !== "string" || !/^\d{4}-\d{2}-\d{2}$/.test(e.date) || Number.isNaN(Date.parse(e.date))) return "日付が正しくありません";
  if (e.maxPerChild !== null && !(Number.isInteger(e.maxPerChild) && e.maxPerChild >= 1 && e.maxPerChild <= MAX_GUARDIANS_PER_CHILD)) return `1人の子につき入場できる人数は1〜${MAX_GUARDIANS_PER_CHILD}人です`;
  if (!Number.isInteger(e.madeAt)) return "設定の時刻が正しくありません";
  if (!Array.isArray(e.windows) || e.windows.length === 0) return "時間帯を1つ以上入れてください";
  for (const w of e.windows) {
    const name = w.label || "時間帯";
    if (typeof w.label !== "string" || w.label.length > 30) return "時間帯の名前は30文字までです";
    if (!isHhmm(w.open) || !isHhmm(w.exit) || (w.close !== null && !isHhmm(w.close))) return `${name}：時刻を HH:MM で入れてください`;
    if (toMinutes(w.open) >= toMinutes(w.exit)) return `${name}：退場時刻は入場開始より後にしてください`;
    if (w.close !== null && (toMinutes(w.close) <= toMinutes(w.open) || toMinutes(w.close) > toMinutes(w.exit)))
      return `${name}：入場の受付終了は、入場開始と退場時刻の間にしてください`;
    if (!Array.isArray(w.targets) || w.targets.length === 0) return `${name}：対象を選んでください`;
    for (const t of w.targets) {
      if (t.grade === null && t.class !== null) return `${name}：対象が正しくありません`;
      if (t.grade !== null && !isGrade(t.grade)) return `${name}：学年が正しくありません`;
      if (t.class !== null && !isClass(t.class)) return `${name}：組が正しくありません`;
    }
  }
  if (!Array.isArray(e.revoked)) return "無効にしたカードの一覧が正しくありません";
  for (const r of e.revoked) {
    if (!isGrade(r.grade) || !isClass(r.class) || !isNumber(r.number) || !(r.slot === 0 || isGuardianSlot(r.slot)) || !Number.isInteger(r.before) || !Number.isInteger(r.year))
      return "無効にしたカードの一覧が正しくありません";
  }
  return null;
}
