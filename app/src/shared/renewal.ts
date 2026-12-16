// 年度更新：進級名簿CSV（旧年,旧組,旧番号,新年,新組,新番号）から、新年度の児童を組み立てる（設計書 12.3）。
// サーバーとテストの両方で使う純粋な関数。氏名は扱わない。

export const RENEWAL_HEADER = ["旧年", "旧組", "旧番号", "新年", "新組", "新番号"];

export type OldChild = { id: number; familyId: string; grade: number; class: string; number: number };
export type NewNumber = { grade: number; class: string; number: number };

export type RenewalPlan = {
  errors: string[];
  warnings: string[];
  /** 在校生：今の家族のまま、新しい番号に付け替える */
  continuing: (NewNumber & { prevChildId: number; familyId: string })[];
  /** 新1年生・転入生：1人1家族として新しく作る */
  newcomers: NewNumber[];
  /** 卒業・転出（旧の名簿にいて、新の名簿にいない） */
  leaving: OldChild[];
  /** 在校している子がいなくなる家族 */
  endingFamilyIds: string[];
  continuingFamilies: number;
};

const label = (n: NewNumber) => `${n.grade}年${n.class}組${n.number}番`;
const key = (n: NewNumber) => `${n.grade}|${n.class}|${n.number}`;

function parseNumber(grade: string, klass: string, number: string): NewNumber | null {
  const g = Number(grade);
  const n = Number(number);
  const k = klass.replace(/組$/, "").trim();
  if (!Number.isInteger(g) || g < 1 || g > 6 || !Number.isInteger(n) || n < 1 || n > 99 || !k || k.length > 10) return null;
  return { grade: g, class: k, number: n };
}

export function planRenewal(oldChildren: OldChild[], rows: string[][]): RenewalPlan {
  const errors: string[] = [];
  const warnings: string[] = [];
  const plan: RenewalPlan = { errors, warnings, continuing: [], newcomers: [], leaving: [], endingFamilyIds: [], continuingFamilies: 0 };

  if (rows.length === 0 || rows[0].map((s) => s.trim()).join(",") !== RENEWAL_HEADER.join(",")) {
    errors.push(`1行目が「${RENEWAL_HEADER.join(",")}」ではありません`);
    return plan;
  }
  const oldByKey = new Map(oldChildren.map((c) => [key(c), c]));
  const usedOld = new Map<number, number>(); // 旧児童ID → 行番号
  const usedNew = new Map<string, number>(); // 新しい番号 → 行番号

  rows.slice(1).forEach((cells, i) => {
    const line = i + 2;
    const r = [...cells, "", "", "", "", "", ""].slice(0, 6).map((s) => s.trim());
    if (r.every((s) => s === "")) return;
    const nw = parseNumber(r[3], r[4], r[5]);
    if (!nw) {
      errors.push(`${line}行目：新年・新組・新番号が正しくありません（${r.slice(3).join(",")}）`);
      return;
    }
    const dupNew = usedNew.get(key(nw));
    if (dupNew) errors.push(`${line}行目：新しい番号 ${label(nw)} が ${dupNew}行目と重複しています`);
    usedNew.set(key(nw), line);

    const oldBlank = r[0] === "" && r[1] === "" && r[2] === "";
    if (oldBlank) {
      plan.newcomers.push(nw);
      return;
    }
    const old = parseNumber(r[0], r[1], r[2]);
    if (!old) {
      errors.push(`${line}行目：旧年・旧組・旧番号が正しくありません（新1年生・転入生は3つとも空にします）`);
      return;
    }
    const child = oldByKey.get(key(old));
    if (!child) {
      errors.push(`${line}行目：旧の名簿に ${label(old)} がいません`);
      return;
    }
    const dupOld = usedOld.get(child.id);
    if (dupOld) {
      errors.push(`${line}行目：旧の ${label(old)} が ${dupOld}行目にもあります`);
      return;
    }
    usedOld.set(child.id, line);
    if (nw.grade !== old.grade + 1) warnings.push(`${line}行目：${label(old)} → ${label(nw)}（学年が1つ上がっていません）`);
    plan.continuing.push({ ...nw, prevChildId: child.id, familyId: child.familyId });
  });

  plan.leaving = oldChildren.filter((c) => !usedOld.has(c.id));
  const staying = new Set(plan.continuing.map((c) => c.familyId));
  plan.continuingFamilies = staying.size;
  plan.endingFamilyIds = [...new Set(oldChildren.map((c) => c.familyId))].filter((f) => !staying.has(f));
  const sixth = plan.leaving.filter((c) => c.grade !== 6).length;
  if (sixth > 0) warnings.push(`6年生以外で、新の名簿にいない児童が ${sixth}人います（転出として扱います）`);
  if (plan.continuing.length + plan.newcomers.length === 0) errors.push("新年度の児童が1人もいません");
  return plan;
}

// ---------------------------------------------------------------- 初年度の名簿（年,組,番号,兄弟グループ）

export type RosterChild = NewNumber & { group: string };
export type RosterPlan = { errors: string[]; families: RosterChild[][] };

/** 名簿CSVから家族を組み立てる（tools/issue_cards と同じ規則。兄弟グループが同じ児童は1家族） */
export function planRoster(rows: string[][]): RosterPlan {
  const errors: string[] = [];
  const head = (rows[0] ?? []).map((s) => s.trim());
  const col = (name: string) => head.indexOf(name);
  if (col("年") < 0 || col("組") < 0 || col("番号") < 0) {
    return { errors: ["1行目を「年,組,番号,兄弟グループ」にしてください"], families: [] };
  }
  const seen = new Map<string, number>();
  const groups = new Map<string, RosterChild[]>();
  const families: RosterChild[][] = [];
  rows.slice(1).forEach((cells, i) => {
    const line = i + 2;
    const get = (name: string) => (col(name) >= 0 ? (cells[col(name)] ?? "").trim() : "");
    const [g, k, n, group] = [get("年"), get("組"), get("番号"), get("兄弟グループ")];
    if (!g && !k && !n) return;
    const c = parseNumber(g, k, n);
    if (!c) {
      errors.push(`${line}行目：年・組・番号が正しくありません（${g},${k},${n}）`);
      return;
    }
    const dup = seen.get(key(c));
    if (dup) {
      errors.push(`${line}行目：${label(c)} が ${dup}行目と重複しています`);
      return;
    }
    seen.set(key(c), line);
    const child = { ...c, group };
    if (group) groups.set(group, [...(groups.get(group) ?? []), child]);
    else families.push([child]);
  });
  families.push(...groups.values());
  if (families.length === 0 && errors.length === 0) errors.push("名簿に児童がいません");
  return { errors, families };
}
