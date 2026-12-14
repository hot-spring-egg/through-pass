// 年度初めの手続きの通知を、いつ・どの家族に送るか（設計書 12.6）。サーバーとテストで使う純粋な関数

export type NotifySettings = { startDates: Record<string, string>; deadline: string; notifyHour: number; reminderDays: number[] };
export type FamilyProcedure = { familyId: string; grades: number[]; done: boolean; later: boolean };
export type NotifyPlan = { kind: string; message: string; familyIds: string[] };

function addDays(date: string, n: number): string {
  const d = new Date(`${date}T00:00:00Z`);
  d.setUTCDate(d.getUTCDate() + n);
  return d.toISOString().slice(0, 10);
}

function md(date: string): string {
  return `${Number(date.slice(5, 7))}月${Number(date.slice(8, 10))}日`;
}

export function parseReminderDays(v: unknown): number[] | null {
  const s = Array.isArray(v) ? v.join(",") : String(v ?? "");
  if (s.trim() === "") return [];
  const days = s.split(/[,、\s]+/).filter(Boolean).map(Number);
  if (days.some((d) => !Number.isInteger(d) || d < 1 || d > 30) || days.length > 5) return null;
  return [...new Set(days)].sort((a, b) => b - a);
}

/**
 * 今日送る通知。手続きが終わった家族には送らない。
 * - 開始日：その家族の学年の開始日（始業式・入学式の日）
 * - 入学式の日：「入学式の後に追加する」を選んだ家族に、もう一度
 * - 締切の N日前：まだ終わっていない家族
 */
export function planProcedureNotifications(today: string, hour: number, s: NotifySettings, families: FamilyProcedure[]): NotifyPlan[] {
  if (hour < s.notifyHour || today > s.deadline) return [];
  const due = `（締切 ${md(s.deadline)}）`;
  const startOf = (f: FamilyProcedure) => f.grades.map((g) => s.startDates[String(g)]).filter(Boolean).sort()[0];
  const open = families.filter((f) => !f.done && startOf(f) && startOf(f) <= today);
  const plans: NotifyPlan[] = [];
  const add = (kind: string, message: string, list: FamilyProcedure[]) => {
    if (list.length > 0) plans.push({ kind, message, familyIds: list.map((f) => f.familyId) });
  };
  const notified = new Set<string>();
  const started = open.filter((f) => startOf(f) === today);
  add("procedure-start", `年度初めの手続きをお願いします${due}。アプリを開いて「手続きをする」を押してください。`, started);
  started.forEach((f) => notified.add(f.familyId));
  if (s.startDates["1"] === today) {
    const later = open.filter((f) => f.later && !notified.has(f.familyId));
    add("procedure-later", `新1年生の兄弟姉妹の登録カードを読み取って、年度初めの手続きを終えてください${due}。`, later);
    later.forEach((f) => notified.add(f.familyId));
  }
  for (const n of s.reminderDays) {
    if (addDays(s.deadline, -n) !== today) continue;
    add(`procedure-reminder-${n}`, `年度初めの手続きの締切まであと${n}日です${due}。まだの方はアプリから手続きをしてください。`, open.filter((f) => !notified.has(f.familyId)));
  }
  return plans;
}
