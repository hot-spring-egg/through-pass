import { describe, expect, it } from "vitest";
import { planRenewal, RENEWAL_HEADER, type OldChild } from "../src/shared/renewal";

const old: OldChild[] = [
  { id: 1, familyId: "f_a", grade: 2, class: "3", number: 15 },
  { id: 2, familyId: "f_a", grade: 5, class: "1", number: 4 }, // 兄弟
  { id: 3, familyId: "f_b", grade: 6, class: "2", number: 7 }, // 卒業
  { id: 4, familyId: "f_c", grade: 3, class: "1", number: 1 },
];
const csv = (lines: string[]) => [RENEWAL_HEADER, ...lines.map((l) => l.split(","))];

describe("planRenewal", () => {
  it("進級・新入生・卒業を分ける", () => {
    const p = planRenewal(old, csv(["2,3,15,3,1,8", "5,1,4,6,2,3", "3,1,1,4,2,30", ",,,1,2,5"]));
    expect(p.errors).toEqual([]);
    expect(p.continuing.map((c) => [c.prevChildId, c.familyId, c.grade, c.class, c.number])).toEqual([
      [1, "f_a", 3, "1", 8],
      [2, "f_a", 6, "2", 3],
      [4, "f_c", 4, "2", 30],
    ]);
    expect(p.newcomers).toEqual([{ grade: 1, class: "2", number: 5 }]);
    expect(p.leaving.map((c) => c.id)).toEqual([3]);
    expect(p.endingFamilyIds).toEqual(["f_b"]);
    expect(p.continuingFamilies).toBe(2);
    expect(p.warnings).toEqual([]);
  });

  it("兄弟の片方がいなくなっても家族は続く", () => {
    const p = planRenewal(old, csv(["2,3,15,3,1,8", "3,1,1,4,2,30"]));
    expect(p.endingFamilyIds).toEqual(["f_b"]);
    expect(p.leaving.map((c) => c.id)).toEqual([2, 3]);
  });

  it("誤りは行番号付きで返す", () => {
    const p = planRenewal(old, csv(["2,3,15,3,1,8", "2,3,15,3,1,9", "9,9,9,3,1,10", ",,,3,1,8", "4,1,1,5,1,1", ",,,7,1,1"]));
    expect(p.errors).toEqual([
      "3行目：旧の 2年3組15番 が 2行目にもあります",
      "4行目：旧年・旧組・旧番号が正しくありません（新1年生・転入生は3つとも空にします）",
      "5行目：新しい番号 3年1組8番 が 2行目と重複しています",
      "6行目：旧の名簿に 4年1組1番 がいません",
      "7行目：新年・新組・新番号が正しくありません（7,1,1）",
    ]);
  });

  it("見出しが違えば止める", () => {
    expect(planRenewal(old, [["a", "b"]]).errors[0]).toContain("1行目");
  });

  it("学年が上がっていない行と、6年生以外の転出は注意として出す", () => {
    const p = planRenewal(old, csv(["2,3,15,2,1,8", "5,1,4,6,2,3"]));
    expect(p.errors).toEqual([]);
    expect(p.warnings[0]).toContain("学年が1つ上がっていません");
    expect(p.warnings[1]).toContain("6年生以外");
  });
});

import { planRoster } from "../src/shared/renewal";

describe("planRoster", () => {
  it("兄弟グループが同じ児童を1家族にする", () => {
    const p = planRoster([["年", "組", "番号", "兄弟グループ"], ["1", "1", "1", ""], ["1", "1", "2", "G1"], ["5", "2組", "3", "G1"], ["3", "2", "15", ""]]);
    expect(p.errors).toEqual([]);
    expect(p.families.map((f) => f.map((c) => `${c.grade}-${c.class}-${c.number}`))).toEqual([["1-1-1"], ["3-2-15"], ["1-1-2", "5-2-3"]]);
  });
  it("重複と誤りを行番号付きで返す", () => {
    const p = planRoster([["年", "組", "番号"], ["1", "1", "1"], ["1", "1", "1"], ["7", "1", "1"]]);
    expect(p.errors).toEqual(["3行目：1年1組1番 が 2行目と重複しています", "4行目：年・組・番号が正しくありません（7,1,1）"]);
  });
});
