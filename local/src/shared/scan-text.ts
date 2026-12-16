// バーコードリーダー（キーボードとして文字を打ち込む機器）で読み取った文字を直す。
//
// リーダーのキーボード設定が「英語（US）」で、端末が「日本語」キーボードのとき、
// 一部の記号が別の文字になる（_ → =、= → ^、: → +）。
// 来校パスのQRの中身（base64url）は「=」を使わないので、元に戻せる。
// Caps Lock が入っていると大文字と小文字が入れ替わるので、入れ替えた候補も作る。
// どの候補が正しいかは、学校の署名を確かめて決める。

const B64 = "[A-Za-z0-9_=-]";

function fix(text: string): string {
  const t = text.replace(/[\u0000-\u001f\u007f]/g, "").trim();
  const prefix = /^(TLE?1)\./.exec(t);
  if (prefix) {
    const [head, ...rest] = t.split(".");
    return [head, ...rest.map((p) => p.replace(/=/g, "_"))].join(".");
  }
  const card = new RegExp(`(?:#k[=^]|^)(${B64}{200,})$`).exec(t);
  if (card) return `#k=${card[1].replace(/=/g, "_")}`;
  return t;
}

function swapCase(s: string): string {
  return s.replace(/[A-Za-z]/g, (c) => (c === c.toUpperCase() ? c.toLowerCase() : c.toUpperCase()));
}

/**
 * 読み取った文字から、試す順に候補を返す（記号を直したもの → 大文字小文字も入れ替えたもの）。
 * 正しく読み取れた文字は、直しても変わらない（base64url に「=」はないため）。
 */
export function scanCandidates(text: string): string[] {
  return [...new Set([fix(text), fix(swapCase(text))])].filter(Boolean);
}
