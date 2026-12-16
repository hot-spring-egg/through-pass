import { CLASSES_PER_GRADE, GRADES, GUARDIANS_PER_CHILD, MAX_GUARDIANS_PER_CHILD, MAX_NUMBER } from "../school";

// 学年・組・出席番号の一覧（名簿は持たず、コードの中で作る）

export type Seat = { grade: number; class: number; number: number };

export const CLASSES: readonly number[] = Array.from({ length: CLASSES_PER_GRADE }, (_, i) => i + 1);
export const NUMBERS: readonly number[] = Array.from({ length: MAX_NUMBER }, (_, i) => i + 1);
/** ふつうに配るカードの保護者番号（1〜6） */
export const GUARDIAN_SLOTS: readonly number[] = Array.from({ length: GUARDIANS_PER_CHILD }, (_, i) => i + 1);
/** 使える保護者番号すべて（1〜12。7〜12は追加のカード） */
export const ALL_GUARDIAN_SLOTS: readonly number[] = Array.from({ length: MAX_GUARDIANS_PER_CHILD }, (_, i) => i + 1);
/** 追加のカードの保護者番号（7〜12） */
export const EXTRA_GUARDIAN_SLOTS: readonly number[] = ALL_GUARDIAN_SLOTS.filter((s) => s > GUARDIANS_PER_CHILD);

export function isGrade(n: unknown): n is number {
  return Number.isInteger(n) && (GRADES as readonly number[]).includes(n as number);
}
export function isClass(n: unknown): n is number {
  return Number.isInteger(n) && (n as number) >= 1 && (n as number) <= CLASSES_PER_GRADE;
}
export function isNumber(n: unknown): n is number {
  return Number.isInteger(n) && (n as number) >= 1 && (n as number) <= MAX_NUMBER;
}
export function isGuardianSlot(n: unknown): n is number {
  return Number.isInteger(n) && (n as number) >= 1 && (n as number) <= MAX_GUARDIANS_PER_CHILD;
}
export function isSeat(s: Seat): boolean {
  return isGrade(s.grade) && isClass(s.class) && isNumber(s.number);
}

/** 1組の1番〜上限まで（count を指定すると1番〜count番） */
export function classSeats(grade: number, cls: number, count = MAX_NUMBER): Seat[] {
  const n = Math.min(Math.max(0, Math.floor(count)), MAX_NUMBER);
  return Array.from({ length: n }, (_, i) => ({ grade, class: cls, number: i + 1 }));
}

/** 全学年・全クラス・全番号（6学年 × 4クラス × 40番 = 960） */
export function allSeats(): Seat[] {
  return GRADES.flatMap((g) => CLASSES.flatMap((c) => classSeats(g, c)));
}

export function seatLabel(s: Seat): string {
  return `${s.grade}年${s.class}組${s.number}番`;
}

export function classLabel(grade: number, cls: number): string {
  return `${grade}年${cls}組`;
}

export function sameSeat(a: Seat, b: Seat): boolean {
  return a.grade === b.grade && a.class === b.class && a.number === b.number;
}
