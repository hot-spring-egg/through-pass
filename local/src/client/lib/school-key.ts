import { importSchoolPublicKey, keyFingerprint } from "../../shared/crypto";

// 受付の端末に登録した学校の公開鍵（最初に読み込んだ行事設定から登録する。コードには入れない）

const STORAGE_KEY = "through-pass:school-public-key";
let cached: { b64: string; key: Promise<CryptoKey> } | null = null;

export function storedSchoolKey(): string | null {
  return localStorage.getItem(STORAGE_KEY);
}

export function setStoredSchoolKey(b64: string | null) {
  if (b64) localStorage.setItem(STORAGE_KEY, b64);
  else localStorage.removeItem(STORAGE_KEY);
  cached = null;
}

/** 登録した学校の公開鍵。まだ登録していなければ例外 */
export function schoolPublicKey(): Promise<CryptoKey> {
  const b64 = storedSchoolKey();
  if (!b64) return Promise.reject(new Error("この端末には、まだ学校の鍵を登録していません。管理画面で作った行事設定を読み込んでください。"));
  if (cached?.b64 !== b64) cached = { b64, key: importSchoolPublicKey(b64) };
  return cached.key;
}

export async function storedFingerprint(): Promise<string | null> {
  const b64 = storedSchoolKey();
  return b64 ? keyFingerprint(b64) : null;
}
