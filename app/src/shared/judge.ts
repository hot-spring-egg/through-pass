import { childLabel, sortChildren, type ChildLabel } from "./labels";
import { toMinutes } from "./time";

// 受付での判定（設計書 5章）。純粋な関数にして、サーバーとテストの両方で使う。

export type Level = "ok" | "warn" | "ng";
export type Target = { grade: number | null; class: string | null };
export type TimeSlot = {
  id: string;
  label: string;
  entryOpen: string;
  entryClose: string | null;
  exitTime: string;
  targets: Target[];
};
export type EventInfo = {
  date: string;
  status: "draft" | "published" | "closed";
  maxPerFamily: number | null;
  allowReentry: boolean;
  requiresRsvp: boolean;
};
/** 家族の事前申込（未回答は null） */
export type Rsvp = { attending: boolean; people: number | null } | null;
export type EntryRecord = { slotId: string; enteredAt: string; exitedAt: string | null };
export type WindowState = "before" | "open" | "late" | "ended";

export type JudgeInput = {
  mode: "entry" | "exit";
  today: string;
  nowMinutes: number;
  slotId: string;
  slotStatus: "unregistered" | "active" | "disabled";
  needsCheck: boolean;
  event: EventInfo;
  timeSlots: TimeSlot[];
  children: ChildLabel[];
  familyEntries: EntryRecord[];
  rsvp: Rsvp;
};

export type ChildWindow = {
  child: string;
  slotLabel: string;
  entryOpen: string;
  entryClose: string | null;
  exitTime: string;
  state: WindowState;
};

export type JudgeResult = {
  level: Level;
  codes: string[];
  messages: string[];
  children: string[]; // 表示用の児童ラベル（要確認のときは空）
  windows: ChildWindow[];
};

/** 児童に適用される時間枠。学級指定 > 学年指定 > 全校 の順に優先する */
export function resolveTimeSlot(child: ChildLabel, slots: TimeSlot[]): TimeSlot | null {
  let best: { slot: TimeSlot; rank: number } | null = null;
  for (const slot of slots) {
    for (const t of slot.targets) {
      let rank = -1;
      if (t.grade === null) rank = 0;
      else if (t.grade === child.grade && t.class === null) rank = 1;
      else if (t.grade === child.grade && t.class === child.class) rank = 2;
      if (rank >= 0 && (!best || rank > best.rank)) best = { slot, rank };
    }
  }
  return best?.slot ?? null;
}

export function windowState(slot: TimeSlot, nowMinutes: number): WindowState {
  const open = toMinutes(slot.entryOpen);
  const exit = toMinutes(slot.exitTime);
  const close = slot.entryClose ? toMinutes(slot.entryClose) : exit;
  if (nowMinutes < open) return "before";
  if (nowMinutes >= exit) return "ended";
  if (nowMinutes >= close) return "late";
  return "open";
}

const STATE_RANK: Record<WindowState, number> = { open: 3, late: 2, before: 1, ended: 0 };

export function familyWindows(children: ChildLabel[], slots: TimeSlot[], nowMinutes: number): ChildWindow[] {
  const out: ChildWindow[] = [];
  for (const c of sortChildren(children)) {
    const s = resolveTimeSlot(c, slots);
    if (!s) continue;
    out.push({
      child: childLabel(c),
      slotLabel: s.label,
      entryOpen: s.entryOpen,
      entryClose: s.entryClose,
      exitTime: s.exitTime,
      state: windowState(s, nowMinutes),
    });
  }
  return out;
}

function hhmmOf(iso: string): string {
  const d = new Date(new Date(iso).getTime() + 9 * 3600 * 1000);
  return d.toISOString().slice(11, 16);
}

export function judge(input: JudgeInput): JudgeResult {
  const labels = sortChildren(input.children).map(childLabel);
  const windows = familyWindows(input.children, input.timeSlots, input.nowMinutes);
  const result = (level: Level, code: string, message: string): JudgeResult => ({
    level,
    codes: [code],
    messages: [message],
    children: input.needsCheck ? [] : labels,
    windows: input.needsCheck ? [] : windows,
  });

  const myEntries = input.familyEntries.filter((e) => e.slotId === input.slotId);
  const openEntry = myEntries.find((e) => e.exitedAt === null);

  if (input.mode === "exit") {
    if (!openEntry) return result("warn", "no_entry", "入場の記録がありません");
    return result("ok", "exit", "退場を記録します");
  }

  // 3. 家族枠が有効か
  if (input.slotStatus !== "active") return result("ng", "slot_inactive", "この家族枠は無効です");
  // 4. 本日の公開中の行事か
  if (input.event.status !== "published" || input.event.date !== input.today) {
    return result("ng", "not_today", "本日の行事ではありません");
  }
  // 4. 対象の学年・学級か
  if (windows.length === 0) return result("ng", "not_target", "本日の対象外です");

  // 5. 時間枠（複数あるときは最も有利な結果）
  const best = windows.reduce((a, b) => (STATE_RANK[b.state] > STATE_RANK[a.state] ? b : a));
  if (best.state === "before") {
    const next = windows
      .filter((w) => w.state === "before")
      .sort((a, b) => toMinutes(a.entryOpen) - toMinutes(b.entryOpen))[0];
    return result("ng", "before", `受付前です（${next.child.split(" ")[0]}は ${next.entryOpen} から）`);
  }
  if (best.state === "ended") return result("ng", "ended", "この学年の時間は終了しました");

  const codes: string[] = [];
  const messages: string[] = [];
  if (best.state === "late") {
    codes.push("late");
    messages.push("受付締切を過ぎています");
  }

  // ほかの家族枠で校内にいる人数
  const othersInside = new Set(
    input.familyEntries.filter((e) => e.exitedAt === null && e.slotId !== input.slotId).map((e) => e.slotId),
  ).size;

  // 6. 事前申込
  if (input.event.requiresRsvp) {
    if (input.rsvp === null) {
      codes.push("no_rsvp");
      messages.push("申込がありません");
    } else if (!input.rsvp.attending) {
      codes.push("rsvp_declined");
      messages.push("「参加しない」で申し込まれています");
    } else if (input.rsvp.people !== null && othersInside >= input.rsvp.people) {
      codes.push("rsvp_people");
      messages.push(`申込の人数（${input.rsvp.people}人）に達しています`);
    }
  }

  // 7. 家族の入校人数の上限
  if (input.event.maxPerFamily !== null) {
    if (othersInside >= input.event.maxPerFamily) {
      codes.push("limit");
      messages.push(`この家族の入校が上限（${input.event.maxPerFamily}人）に達しています`);
    }
  }

  // 8. 入校済みか
  if (openEntry) {
    codes.push("already_in");
    messages.push(`入校済みです（${hhmmOf(openEntry.enteredAt)}）`);
  } else if (myEntries.length > 0 && !input.event.allowReentry) {
    codes.push("no_reentry");
    messages.push("この行事は再入場できません");
  }

  // 9. 要確認
  if (input.needsCheck) {
    return { level: "warn", codes: ["needs_check"], messages: ["職員室へ確認してください"], children: [], windows: [] };
  }

  if (codes.length > 0) return { level: "warn", codes, messages, children: labels, windows };
  return {
    level: "ok",
    codes: [myEntries.length > 0 ? "reentry" : "ok"],
    messages: [myEntries.length > 0 ? "入校可（再入場）" : "入校可"],
    children: labels,
    windows,
  };
}
