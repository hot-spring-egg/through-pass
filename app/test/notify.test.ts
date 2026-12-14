import { describe, expect, it } from "vitest";
import { parseReminderDays, planProcedureNotifications, type NotifySettings } from "../src/shared/notify";

const s: NotifySettings = {
  startDates: { "1": "2027-04-07", "2": "2027-04-06", "3": "2027-04-06", "4": "2027-04-06", "5": "2027-04-06", "6": "2027-04-06" },
  deadline: "2027-04-30",
  notifyHour: 15,
  reminderDays: [7, 2],
};
const fams = [
  { familyId: "a", grades: [3], done: false, later: false },
  { familyId: "b", grades: [1], done: false, later: false },
  { familyId: "c", grades: [5, 1], done: false, later: false },
  { familyId: "d", grades: [4], done: false, later: true },
  { familyId: "e", grades: [2], done: true, later: false },
];
const kinds = (today: string, hour = 15) => planProcedureNotifications(today, hour, s, fams).map((p) => `${p.kind}:${p.familyIds.join("")}`);

describe("planProcedureNotifications", () => {
  it("始業式の日は2〜6年の家族に（15時より前は送らない）", () => {
    expect(kinds("2027-04-06", 14)).toEqual([]);
    expect(kinds("2027-04-06")).toEqual(["procedure-start:acd"]);
  });
  it("入学式の日は1年だけの家族と、入学式の後に追加すると選んだ家族に", () => {
    expect(kinds("2027-04-07")).toEqual(["procedure-start:b", "procedure-later:d"]);
  });
  it("締切の7日前・2日前は、終わっていない家族に", () => {
    expect(kinds("2027-04-23")).toEqual(["procedure-reminder-7:abcd"]);
    expect(kinds("2027-04-28")).toEqual(["procedure-reminder-2:abcd"]);
    expect(kinds("2027-04-24")).toEqual([]);
  });
  it("締切後は送らない", () => {
    expect(kinds("2027-05-01")).toEqual([]);
  });
  it("通知日の書き方", () => {
    expect(parseReminderDays("7,2")).toEqual([7, 2]);
    expect(parseReminderDays("2、7")).toEqual([7, 2]);
    expect(parseReminderDays("")).toEqual([]);
    expect(parseReminderDays("0")).toBeNull();
  });
});
