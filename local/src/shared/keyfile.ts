import { fromB64url, toB64url } from "./b64";
import { EC_PARAMS } from "./crypto";

// 学校の鍵ファイル：秘密鍵をパスワードで暗号化して保存する（PBKDF2 + AES-GCM）。
// パスワードを忘れると鍵は取り出せない。ファイルは2か所以上に保管する。

export const KEYFILE_TYPE = "through-pass-school-key";
export const DEFAULT_ITERATIONS = 600_000;
export const MIN_PASSWORD_LENGTH = 10;

export type KeyFile = {
  type: typeof KEYFILE_TYPE;
  version: 1;
  school: string; // 使わない（学校名は鍵ファイルにも入れない。古い形との互換のため空文字）
  createdAt: string;
  publicKey: string; // x‖y（64バイト）の base64url
  kdf: { name: "PBKDF2"; hash: "SHA-256"; iterations: number; salt: string };
  iv: string;
  data: string;
};

async function deriveAesKey(password: string, salt: Uint8Array<ArrayBuffer>, iterations: number): Promise<CryptoKey> {
  const base = await crypto.subtle.importKey("raw", new TextEncoder().encode(password), "PBKDF2", false, ["deriveKey"]);
  return crypto.subtle.deriveKey({ name: "PBKDF2", hash: "SHA-256", salt, iterations }, base, { name: "AES-GCM", length: 256 }, false, ["encrypt", "decrypt"]);
}

export function publicKeyOfJwk(jwk: JsonWebKey): string {
  const x = fromB64url(jwk.x!);
  const y = fromB64url(jwk.y!);
  const out = new Uint8Array(64);
  out.set(x, 0);
  out.set(y, 32);
  return toB64url(out);
}

/** 学校の鍵を新しく作る。返す秘密鍵は取り出し不可 */
export async function createSchoolKey(
  password: string,
  iterations = DEFAULT_ITERATIONS,
): Promise<{ file: KeyFile; privateKey: CryptoKey; publicKey: string }> {
  if (password.length < MIN_PASSWORD_LENGTH) throw new Error(`パスワードは${MIN_PASSWORD_LENGTH}文字以上にしてください`);
  const pair = (await crypto.subtle.generateKey(EC_PARAMS, true, ["sign", "verify"])) as CryptoKeyPair;
  const jwk = await crypto.subtle.exportKey("jwk", pair.privateKey);
  const publicKey = publicKeyOfJwk(jwk);
  const salt = crypto.getRandomValues(new Uint8Array(new ArrayBuffer(16)));
  const iv = crypto.getRandomValues(new Uint8Array(new ArrayBuffer(12)));
  const aes = await deriveAesKey(password, salt, iterations);
  const plain = new TextEncoder().encode(JSON.stringify({ kty: "EC", crv: "P-256", x: jwk.x, y: jwk.y, d: jwk.d }));
  const data = await crypto.subtle.encrypt({ name: "AES-GCM", iv }, aes, plain);
  const file: KeyFile = {
    type: KEYFILE_TYPE,
    version: 1,
    school: "",
    createdAt: new Date().toISOString(),
    publicKey,
    kdf: { name: "PBKDF2", hash: "SHA-256", iterations, salt: toB64url(salt) },
    iv: toB64url(iv),
    data: toB64url(data),
  };
  const privateKey = await crypto.subtle.importKey("jwk", { kty: "EC", crv: "P-256", x: jwk.x, y: jwk.y, d: jwk.d }, EC_PARAMS, false, ["sign"]);
  return { file, privateKey, publicKey };
}

export function parseKeyFile(text: string): KeyFile | null {
  try {
    const f = JSON.parse(text) as KeyFile;
    if (f?.type !== KEYFILE_TYPE || f.version !== 1 || f.kdf?.name !== "PBKDF2" || typeof f.data !== "string" || typeof f.publicKey !== "string") return null;
    if (!Number.isInteger(f.kdf.iterations) || f.kdf.iterations < 1) return null;
    return f;
  } catch {
    return null;
  }
}

/** パスワードで鍵ファイルを開く。違っていれば例外 */
export async function unlockKeyFile(file: KeyFile, password: string): Promise<CryptoKey> {
  const aes = await deriveAesKey(password, fromB64url(file.kdf.salt), file.kdf.iterations);
  let plain: ArrayBuffer;
  try {
    plain = await crypto.subtle.decrypt({ name: "AES-GCM", iv: fromB64url(file.iv) }, aes, fromB64url(file.data));
  } catch {
    throw new Error("パスワードが違います");
  }
  const jwk = JSON.parse(new TextDecoder().decode(plain)) as JsonWebKey;
  if (publicKeyOfJwk(jwk) !== file.publicKey) throw new Error("鍵ファイルが壊れています");
  return crypto.subtle.importKey("jwk", jwk, EC_PARAMS, false, ["sign"]);
}
