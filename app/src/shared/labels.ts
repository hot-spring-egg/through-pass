export type ChildLabel = { grade: number; class: string; number: number };

export function classLabel(klass: string): string {
  return /^\d+$/.test(klass) ? `${klass}組` : klass;
}

export function childLabel(c: ChildLabel): string {
  return `${c.grade}年${classLabel(c.class)} ${c.number}番`;
}

export function sortChildren<T extends ChildLabel>(list: T[]): T[] {
  return [...list].sort((a, b) => b.grade - a.grade || a.class.localeCompare(b.class, "ja", { numeric: true }) || a.number - b.number);
}
