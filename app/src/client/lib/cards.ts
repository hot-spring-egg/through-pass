import { sha256Hex } from "../../shared/b64";

// 登録コード（12文字、読み間違えやすい文字を除く）。tools/issue_cards と同じ形式
const CODE_ALPHABET = "23456789ABCDEFGHJKMNPQRSTUVWXYZ";
const CODE_LENGTH = 12;

/** ブラウザの暗号用の乱数でコードを作る（偏りが出ないよう、範囲外の値は捨てる） */
export function newCode(): string {
  const limit = 256 - (256 % CODE_ALPHABET.length);
  let raw = "";
  while (raw.length < CODE_LENGTH) {
    for (const b of crypto.getRandomValues(new Uint8Array(32))) {
      if (b < limit && raw.length < CODE_LENGTH) raw += CODE_ALPHABET[b % CODE_ALPHABET.length];
    }
  }
  return raw.match(/.{4}/g)!.join("-");
}

/** サーバーに送るハッシュ（ハイフンを除いた大文字のSHA-256） */
export function codeHash(code: string): Promise<string> {
  return sha256Hex(code.replace(/-/g, "").toUpperCase());
}
