import type { EntryRecord, Level, Method, Mode } from "./judge";
import { jstNow } from "./time";

// 入校記録のCSV（受付の端末から書き出し、管理画面で取り込む）

const HEADER = ["記録ID", "行事ID", "日付", "時刻", "入退", "年度", "学年", "組", "番号", "保護者", "方法", "判定", "メモ", "受付", "カードID", "QR時刻", "日時"];
const MODE_JP: Record<Mode, string> = { entry: "入場", exit: "退場" };
const METHOD_JP: Record<Method, string> = { app: "スマホ", card: "紙のカード", manual: "手動" };
const LEVEL_JP: Record<Level, string> = { ok: "OK", warn: "要確認", ng: "NG" };

function cell(v: string | number | null): string {
  const s = v === null ? "" : String(v);
  // 表計算ソフトで式として扱われないようにする
  const safe = /^[=+\-@\t\r]/.test(s) ? `'${s}` : s;
  return /[",\n]/.test(safe) ? `"${safe.replace(/"/g, '""')}"` : safe;
}

export function recordsToCsv(records: EntryRecord[]): string {
  const rows = records.map((r) => {
    const j = jstNow(new Date(r.at));
    return [r.id, r.eventId, j.date, j.hhmm, MODE_JP[r.mode], r.year, r.grade, r.class, r.number, r.slot || "", METHOD_JP[r.method], LEVEL_JP[r.level], r.note, r.device, r.passId, r.qrTs, r.at];
  });
  // Excel で文字化けしないように BOM を付ける
  return "﻿" + [HEADER, ...rows].map((row) => row.map(cell).join(",")).join("\r\n") + "\r\n";
}

export function parseCsvRows(text: string): string[][] {
  const rows: string[][] = [];
  let row: string[] = [];
  let cur = "";
  let q = false;
  const t = text.replace(/^﻿/, "");
  for (let i = 0; i < t.length; i++) {
    const ch = t[i];
    if (q) {
      if (ch === '"' && t[i + 1] === '"') {
        cur += '"';
        i++;
      } else if (ch === '"') q = false;
      else cur += ch;
    } else if (ch === '"') q = true;
    else if (ch === ",") {
      row.push(cur);
      cur = "";
    } else if (ch === "\n" || ch === "\r") {
      if (ch === "\r" && t[i + 1] === "\n") i++;
      row.push(cur);
      rows.push(row);
      row = [];
      cur = "";
    } else cur += ch;
  }
  if (cur || row.length) {
    row.push(cur);
    rows.push(row);
  }
  return rows.filter((r) => r.some((c) => c !== ""));
}

const unq = (s: string) => (s.startsWith("'") && /^'[=+\-@]/.test(s) ? s.slice(1) : s);
const invert = <T extends string>(m: Record<T, string>) => Object.fromEntries(Object.entries(m).map(([k, v]) => [v, k])) as Record<string, T>;
const MODE_IN = invert(MODE_JP);
const METHOD_IN = invert(METHOD_JP);
const LEVEL_IN = invert(LEVEL_JP);

/** 受付の端末が書き出したCSVを読む。形が違えば例外 */
export function csvToRecords(text: string): EntryRecord[] {
  const rows = parseCsvRows(text);
  if (!rows.length || rows[0].join(",") !== HEADER.join(",")) throw new Error("受付の端末から書き出したCSVではありません");
  return rows.slice(1).map((c, i) => {
    const v = c.map(unq);
    const num = (s: string) => {
      const n = Number(s);
      if (!Number.isInteger(n)) throw new Error(`${i + 2}行目：数字が正しくありません`);
      return n;
    };
    const mode = MODE_IN[v[4]];
    const method = METHOD_IN[v[10]];
    const level = LEVEL_IN[v[11]];
    if (!mode || !method || !level || !v[0] || Number.isNaN(Date.parse(v[16]))) throw new Error(`${i + 2}行目の形が正しくありません`);
    return {
      id: v[0],
      eventId: v[1],
      at: v[16],
      mode,
      year: num(v[5]),
      grade: num(v[6]),
      class: num(v[7]),
      number: num(v[8]),
      slot: v[9] ? num(v[9]) : 0,
      method,
      level,
      note: v[12],
      device: v[13],
      passId: v[14],
      qrTs: v[15] ? num(v[15]) : null,
    };
  });
}
