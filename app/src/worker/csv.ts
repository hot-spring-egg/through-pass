// 簡単なCSVの読み込み（このアプリで扱うCSVは、引用符やカンマを含む値を使わない）

export type Csv = string[][];

export function parseCsv(text: string): Csv {
  const rows: Csv = [];
  for (const line of text.replace(/^\ufeff/, "").split(/\r?\n/)) {
    if (line.trim() === "") continue;
    rows.push(line.split(",").map((s) => s.trim()));
  }
  return rows;
}
