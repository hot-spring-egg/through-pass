import { SCHOOL_PUBLIC_KEY } from "../../school";
import { importSchoolPublicKey } from "../../shared/crypto";

let cached: Promise<CryptoKey> | null = null;

/** コードに入っている学校の公開鍵。まだ入っていなければ例外 */
export function schoolPublicKey(): Promise<CryptoKey> {
  if (!SCHOOL_PUBLIC_KEY) return Promise.reject(new Error("このアプリには、まだ学校の公開鍵が入っていません（管理者が設定します）。"));
  cached ??= importSchoolPublicKey(SCHOOL_PUBLIC_KEY);
  return cached;
}
