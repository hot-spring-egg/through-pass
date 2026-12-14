import type { ChildLabel } from "../shared/labels";
import type { EntryRecord, Rsvp, TimeSlot } from "../shared/judge";

// 家族・行事まわりのDB読み込み

export async function familyChildren(db: D1Database, familyId: string, schoolYear: number): Promise<ChildLabel[]> {
  const { results } = await db
    .prepare("SELECT grade, class, number FROM children WHERE family_id = ? AND school_year = ?")
    .bind(familyId, schoolYear)
    .all<ChildLabel>();
  return results;
}

export type EventRow = {
  id: string;
  name: string;
  category: string;
  date: string;
  max_per_family: number | null;
  allow_reentry: number;
  exit_check: number;
  status: "draft" | "published" | "closed";
  requires_rsvp: number;
  rsvp_deadline: string | null;
};

export async function familyRsvp(db: D1Database, eventId: string, familyId: string): Promise<Rsvp> {
  const r = await db
    .prepare("SELECT attending, people FROM rsvps WHERE event_id = ? AND family_id = ?")
    .bind(eventId, familyId)
    .first<{ attending: number; people: number | null }>();
  return r ? { attending: r.attending === 1, people: r.people } : null;
}

export async function eventTimeSlots(db: D1Database, eventIds: string[]): Promise<Map<string, TimeSlot[]>> {
  const map = new Map<string, TimeSlot[]>();
  if (eventIds.length === 0) return map;
  const ph = eventIds.map(() => "?").join(",");
  const slots = await db
    .prepare(`SELECT id, event_id, label, entry_open, entry_close, exit_time FROM event_time_slots WHERE event_id IN (${ph}) ORDER BY entry_open, label`)
    .bind(...eventIds)
    .all<{ id: string; event_id: string; label: string; entry_open: string; entry_close: string | null; exit_time: string }>();
  const slotIds = slots.results.map((s) => s.id);
  const targets = new Map<string, { grade: number | null; class: string | null }[]>();
  if (slotIds.length > 0) {
    const tph = slotIds.map(() => "?").join(",");
    const t = await db
      .prepare(`SELECT time_slot_id, grade, class FROM event_slot_targets WHERE time_slot_id IN (${tph})`)
      .bind(...slotIds)
      .all<{ time_slot_id: string; grade: number | null; class: string | null }>();
    for (const r of t.results) {
      const list = targets.get(r.time_slot_id) ?? [];
      list.push({ grade: r.grade, class: r.class });
      targets.set(r.time_slot_id, list);
    }
  }
  for (const s of slots.results) {
    const list = map.get(s.event_id) ?? [];
    list.push({
      id: s.id,
      label: s.label,
      entryOpen: s.entry_open,
      entryClose: s.entry_close,
      exitTime: s.exit_time,
      targets: targets.get(s.id) ?? [],
    });
    map.set(s.event_id, list);
  }
  return map;
}

export async function familyEntries(db: D1Database, eventId: string, familyId: string): Promise<EntryRecord[]> {
  const { results } = await db
    .prepare("SELECT slot_id AS slotId, entered_at AS enteredAt, exited_at AS exitedAt FROM entries WHERE event_id = ? AND family_id = ? ORDER BY entered_at, id")
    .bind(eventId, familyId)
    .all<EntryRecord>();
  return results;
}
