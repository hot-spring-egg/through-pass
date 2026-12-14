import { describe, expect, it } from "vitest";
import { judge, resolveTimeSlot, type JudgeInput, type TimeSlot } from "../src/shared/judge";
import { toMinutes } from "../src/shared/time";

const slotsByGrade: TimeSlot[] = [
  { id: "a", label: "A", entryOpen: "08:45", entryClose: "09:15", exitTime: "10:00", targets: [{ grade: 1, class: null }, { grade: 2, class: null }] },
  { id: "b", label: "B", entryOpen: "09:55", entryClose: "10:25", exitTime: "11:10", targets: [{ grade: 3, class: null }, { grade: 4, class: null }] },
  { id: "c", label: "C", entryOpen: "11:05", entryClose: "11:35", exitTime: "12:20", targets: [{ grade: 5, class: null }, { grade: 6, class: null }] },
];

function base(over: Partial<JudgeInput> = {}): JudgeInput {
  return {
    mode: "entry",
    today: "2027-06-10",
    nowMinutes: toMinutes("09:00"),
    slotId: "s_me",
    slotStatus: "active",
    needsCheck: false,
    event: { date: "2027-06-10", status: "published", maxPerFamily: null, allowReentry: true, requiresRsvp: false },
    timeSlots: slotsByGrade,
    children: [{ grade: 1, class: "2", number: 5 }],
    familyEntries: [],
    rsvp: null,
    ...over,
  };
}

describe("resolveTimeSlot", () => {
  it("学級指定が学年指定より優先される", () => {
    const slots: TimeSlot[] = [
      { id: "g", label: "学年", entryOpen: "09:00", entryClose: null, exitTime: "10:00", targets: [{ grade: 3, class: null }] },
      { id: "k", label: "3年2組", entryOpen: "10:00", entryClose: null, exitTime: "11:00", targets: [{ grade: 3, class: "2" }] },
      { id: "all", label: "全校", entryOpen: "08:00", entryClose: null, exitTime: "12:00", targets: [{ grade: null, class: null }] },
    ];
    expect(resolveTimeSlot({ grade: 3, class: "2", number: 1 }, slots)?.id).toBe("k");
    expect(resolveTimeSlot({ grade: 3, class: "1", number: 1 }, slots)?.id).toBe("g");
    expect(resolveTimeSlot({ grade: 5, class: "1", number: 1 }, slots)?.id).toBe("all");
  });
});

describe("judge", () => {
  it("受付時間内なら入校可", () => {
    const r = judge(base());
    expect(r.level).toBe("ok");
    expect(r.children).toEqual(["1年2組 5番"]);
  });

  it("無効な家族枠は入校不可", () => {
    expect(judge(base({ slotStatus: "disabled" })).codes).toEqual(["slot_inactive"]);
  });

  it("本日以外・非公開の行事は入校不可", () => {
    expect(judge(base({ today: "2027-06-11" })).codes).toEqual(["not_today"]);
    expect(judge(base({ event: { ...base().event, status: "draft" } })).codes).toEqual(["not_today"]);
  });

  it("対象外の学年は入校不可", () => {
    const r = judge(base({ timeSlots: [slotsByGrade[1]] }));
    expect(r.level).toBe("ng");
    expect(r.codes).toEqual(["not_target"]);
  });

  it("受付開始前・締切後・退場時刻後", () => {
    expect(judge(base({ nowMinutes: toMinutes("08:30") })).messages[0]).toBe("受付前です（1年2組は 08:45 から）");
    const late = judge(base({ nowMinutes: toMinutes("09:30") }));
    expect(late.level).toBe("warn");
    expect(late.codes).toEqual(["late"]);
    expect(judge(base({ nowMinutes: toMinutes("10:00") })).codes).toEqual(["ended"]);
  });

  it("兄弟姉妹が別の時間枠なら、開いている方で入校できる", () => {
    const children = [
      { grade: 1, class: "2", number: 5 },
      { grade: 5, class: "1", number: 3 },
    ];
    const r = judge(base({ children, nowMinutes: toMinutes("11:10") }));
    expect(r.level).toBe("ok");
    expect(r.windows.map((w) => w.state)).toEqual(["open", "ended"]);
    expect(r.children).toEqual(["5年1組 3番", "1年2組 5番"]);
  });

  it("入校済みは警告、退場後の再入場は設定に従う", () => {
    const entered = [{ slotId: "s_me", enteredAt: "2027-06-10T00:05:00.000Z", exitedAt: null }];
    const r = judge(base({ familyEntries: entered }));
    expect(r.level).toBe("warn");
    expect(r.messages).toEqual(["入校済みです（09:05）"]);

    const exited = [{ slotId: "s_me", enteredAt: "2027-06-10T00:05:00.000Z", exitedAt: "2027-06-10T00:20:00.000Z" }];
    expect(judge(base({ familyEntries: exited })).codes).toEqual(["reentry"]);
    expect(judge(base({ familyEntries: exited, event: { ...base().event, allowReentry: false } })).codes).toEqual(["no_reentry"]);
  });

  it("家族の入校上限", () => {
    const others = [
      { slotId: "s_a", enteredAt: "2027-06-10T00:05:00.000Z", exitedAt: null },
      { slotId: "s_b", enteredAt: "2027-06-10T00:06:00.000Z", exitedAt: null },
    ];
    const r = judge(base({ familyEntries: others, event: { ...base().event, maxPerFamily: 2 } }));
    expect(r.codes).toEqual(["limit"]);
    const ok = judge(base({ familyEntries: others.slice(0, 1), event: { ...base().event, maxPerFamily: 2 } }));
    expect(ok.level).toBe("ok");
  });

  it("要確認の家族は番号を出さずに警告する", () => {
    const r = judge(base({ needsCheck: true }));
    expect(r.level).toBe("warn");
    expect(r.codes).toEqual(["needs_check"]);
    expect(r.children).toEqual([]);
  });

  it("要確認でも入校不可の判定が優先される", () => {
    const r = judge(base({ needsCheck: true, nowMinutes: toMinutes("08:00") }));
    expect(r.level).toBe("ng");
    expect(r.children).toEqual([]);
  });

  it("退場モード", () => {
    expect(judge(base({ mode: "exit" })).codes).toEqual(["no_entry"]);
    const entered = [{ slotId: "s_me", enteredAt: "2027-06-10T00:05:00.000Z", exitedAt: null }];
    expect(judge(base({ mode: "exit", familyEntries: entered })).level).toBe("ok");
  });

  describe("事前申込", () => {
    const ev = { date: "2027-06-10", status: "published" as const, maxPerFamily: 2, allowReentry: true, requiresRsvp: true };
    it("申込がなければ職員判断", () => {
      const r = judge(base({ event: ev }));
      expect(r.level).toBe("warn");
      expect(r.codes).toEqual(["no_rsvp"]);
    });
    it("「参加しない」の申込も職員判断", () => {
      expect(judge(base({ event: ev, rsvp: { attending: false, people: null } })).codes).toEqual(["rsvp_declined"]);
    });
    it("参加の申込があれば入校可", () => {
      expect(judge(base({ event: ev, rsvp: { attending: true, people: 2 } })).level).toBe("ok");
    });
    it("申込の人数がすでに校内にいれば職員判断", () => {
      const r = judge(
        base({
          event: ev,
          rsvp: { attending: true, people: 1 },
          familyEntries: [{ slotId: "s_other", enteredAt: "2027-06-10T00:05:00Z", exitedAt: null }],
        }),
      );
      expect(r.level).toBe("warn");
      expect(r.codes).toEqual(["rsvp_people"]);
    });
    it("申込が不要な行事では申込を見ない", () => {
      expect(judge(base({ rsvp: { attending: false, people: null } })).level).toBe("ok");
    });
  });
});
