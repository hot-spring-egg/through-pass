import { PREVIOUS_YEAR_CARD_UNTIL, GRADES } from "../school";
import { PASS_MAX_SKEW_SEC, type CardInfo } from "./crypto";
import { eventYear, targetLabel, type EventConfig, type Revocation, type TimeWindow } from "./event";
import { seatLabel, type Seat } from "./roster";
import { jstNow, toMinutes } from "./time";

// 受付での判定。通信せずに、受付の端末の中だけで行う。

export type Level = "ok" | "warn" | "ng";
export type Method = "app" | "card" | "manual";
export type Mode = "entry" | "exit";

/** 受付の端末に残す記録 */
export type EntryRecord = {
  id: string;
  eventId: string;
  at: string; // ISO
  mode: Mode;
  year: number; // カードの年度
  grade: number;
  class: number;
  number: number;
  slot: number; // 保護者の番号（手動は0）
  passId: string; // カードのID（手動は manual-…）
  method: Method;
  level: Level;
  qrTs: number | null;
  note: string;
  device: string;
};

export type WindowState = "before" | "open" | "late" | "ended";

export type JudgeInput = {
  mode: Mode;
  now: Date;
  event: EventConfig;
  card: CardInfo;
  passId: string;
  method: Method;
  qrTs: number | null;
  records: EntryRecord[]; // この行事の、この端末の記録
};

export type JudgeResult = {
  level: Level;
  head: string;
  messages: string[];
  child: string; // 「3年1組8番」（今年度の学年）
  guardian: string; // 「保護者2」
  window: (TimeWindow & { state: WindowState }) | null;
  /** 記録してよいか（ok は自動で記録、warn は職員が確かめてから記録、ng は記録しない） */
  recordable: boolean;
  duplicate: boolean;
};

export function windowState(w: TimeWindow, nowMinutes: number): WindowState {
  const open = toMinutes(w.open);
  const exit = toMinutes(w.exit);
  const close = w.close ? toMinutes(w.close) : exit;
  if (nowMinutes < open) return "before";
  if (nowMinutes >= exit) return "ended";
  if (nowMinutes >= close) return "late";
  return "open";
}

/** 子に当てはまる時間帯。組の指定 > 学年の指定 > 全校 の順。組が分からない（前年度のカード）ときは学年で探す */
export function resolveWindow(seat: { grade: number; class: number | null }, windows: TimeWindow[]): { window: TimeWindow; classUnknown: boolean } | null {
  let best: { window: TimeWindow; rank: number; classUnknown: boolean } | null = null;
  for (const w of windows) {
    for (const t of w.targets) {
      let rank = -1;
      let classUnknown = false;
      if (t.grade === null) rank = 0;
      else if (t.grade === seat.grade && t.class === null) rank = 2;
      else if (t.grade === seat.grade && seat.class !== null && t.class === seat.class) rank = 3;
      else if (t.grade === seat.grade && seat.class === null) {
        rank = 1;
        classUnknown = true;
      }
      if (rank >= 0 && (!best || rank > best.rank)) best = { window: w, rank, classUnknown };
    }
  }
  return best ? { window: best.window, classUnknown: best.classUnknown } : null;
}

export function isRevoked(card: CardInfo, revoked: Revocation[]): boolean {
  return revoked.some(
    (r) =>
      r.year === card.year &&
      r.grade === card.grade &&
      r.class === card.class &&
      r.number === card.number &&
      (r.slot === 0 || r.slot === card.slot) &&
      card.issued < r.before,
  );
}

function hhmm(iso: string): string {
  return jstNow(new Date(iso)).hhmm;
}

function sameChild(r: EntryRecord, c: Seat & { year: number }): boolean {
  return r.year === c.year && r.grade === c.grade && r.class === c.class && r.number === c.number;
}

export function judge(input: JudgeInput): JudgeResult {
  const { event, card, mode } = input;
  const now = jstNow(input.now);
  const year = eventYear(event);
  const guardian = card.slot ? `保護者${card.slot}` : "職員が記録";
  const messages: string[] = [];
  let child = seatLabel(card);
  const ng = (head: string, ...msg: string[]): JudgeResult => ({
    level: "ng",
    head,
    messages: msg,
    child,
    guardian,
    window: null,
    recordable: false,
    duplicate: false,
  });

  if (event.date !== now.date) return ng("今日の行事ではありません", `この設定は ${event.date} の「${event.name}」です。今日の行事の設定を読み込んでください。`);

  // スマホのQRは時刻を確かめる（スクリーンショットの使い回しを防ぐ）
  if (input.method === "app") {
    const diff = Math.abs(Math.floor(input.now.getTime() / 1000) - (input.qrTs ?? 0));
    if (diff > PASS_MAX_SKEW_SEC)
      return ng("QRの時刻が合いません", "保護者にアプリを開き直してもらい、もう一度読み取ってください。", "続く場合は、スマホまたは受付の端末の時計がずれています。");
  }

  // カードの年度（前年度のカードは、新しいカードを配り終えるまで学年を1つ上げて使える）
  let grade = card.grade;
  let cls: number | null = card.class;
  if (card.year === year - 1 && event.date <= `${year}-${PREVIOUS_YEAR_CARD_UNTIL}`) {
    grade = card.grade + 1;
    cls = null;
    if (!(GRADES as readonly number[]).includes(grade)) return ng("卒業した学年のカードです", `${card.year}年度 ${seatLabel(card)} のカードです。`);
    child = `${grade}年（前年度 ${seatLabel(card)}）`;
    messages.push(`前年度のカードです。今年度のカードを受け取っていれば、そちらを使ってもらってください。`);
  } else if (card.year < year) {
    return ng("期限が切れたカードです", `${card.year}年度のカードです。今年度のカードを使ってもらってください。`);
  } else if (card.year > year) {
    return ng("まだ使えないカードです", `${card.year}年度のカードです。`);
  }

  if (input.method !== "manual" && isRevoked(card, event.revoked)) return ng("無効にしたカードです", "このカードは学校で無効にしました。再発行したカードを使ってもらってください。");

  const found = resolveWindow({ grade, class: cls }, event.windows);
  if (!found) return ng("この行事の対象ではありません", `${grade}年${cls ? `${cls}組` : ""}は、この行事の対象に入っていません。`);
  if (found.classUnknown)
    messages.push(`この時間帯の対象は ${found.window.targets.map(targetLabel).join("・")} です。前年度のカードのため、組は確かめられません。`);
  const state = windowState(found.window, now.minutes);
  const window = { ...found.window, state };

  const mine = input.records.filter((r) => r.passId === input.passId);
  let level: Level = found.classUnknown || messages.length > 0 ? "warn" : "ok";
  let head = mode === "entry" ? "入場できます" : "退場を記録します";
  let duplicate = false;

  // 同じQRをもう一度読んだ（記録済み）
  if (input.qrTs !== null && mine.some((r) => r.qrTs === input.qrTs && r.mode === mode)) {
    return { level: "warn", head: "記録済みのQRです", messages: ["このQRはすでに記録しました。別の人が同じ画面を見せている場合は、確かめてください。"], child, guardian, window, recordable: false, duplicate: true };
  }

  const last = mine.at(-1);
  const inside = last?.mode === "entry";

  if (mode === "entry") {
    if (state === "ended") return { ...ng("この時間帯は終わりました", `${found.window.label}は ${found.window.exit} までです。`), window };
    if (state === "before") {
      level = "warn";
      messages.push(`入場は ${found.window.open} からです。`);
    } else if (state === "late") {
      level = "warn";
      messages.push(`入場の受付は ${found.window.close} までです（退場 ${found.window.exit}）。`);
    }
    if (inside) {
      level = "warn";
      duplicate = true;
      head = "すでに入場しています";
      messages.push(`${hhmm(last!.at)} に入場を記録しています。`);
    } else if (last && !event.allowReentry) {
      level = "warn";
      messages.push(`再入場です（${hhmm(last.at)} に退場）。`);
    }
    if (event.maxPerChild !== null && !inside) {
      const others = new Set(input.records.filter((r) => r.mode === "entry" && r.passId !== input.passId && sameChild(r, card)).map((r) => r.passId));
      if (others.size >= event.maxPerChild) {
        level = "warn";
        messages.push(`この子の保護者は、すでに${others.size}人入場しています（1人の子につき${event.maxPerChild}人まで）。`);
      }
    }
  } else {
    if (!inside) {
      level = "warn";
      messages.push("この受付の端末には入場の記録がありません（別の受付で入場した場合もあります）。");
    }
  }

  if (input.method === "card") messages.push("紙の登録カードで確かめました。");
  if (input.method === "manual") {
    level = "warn";
    messages.push("職員が番号で記録します。保護者であることを確かめてください。");
  }
  if (level === "warn" && head === "入場できます") head = "確かめてください";
  return { level, head, messages, child, guardian, window, recordable: true, duplicate };
}

/** カードがその日に使えるか（current: 今年度、previous: 前年度だが4月末まで使える） */
export function cardStatus(cardYear: number, date: string): "current" | "previous" | "expired" | "future" {
  const year = Number(date.slice(0, 4)) - (Number(date.slice(5, 7)) >= 4 ? 0 : 1);
  if (cardYear === year) return "current";
  if (cardYear === year - 1 && date <= `${year}-${PREVIOUS_YEAR_CARD_UNTIL}`) return "previous";
  return cardYear < year ? "expired" : "future";
}

/** カードを使える最後の日 */
export function cardLastDay(cardYear: number): string {
  return `${cardYear + 1}-${PREVIOUS_YEAR_CARD_UNTIL}`;
}
