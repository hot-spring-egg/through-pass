import { fromB64url, toB64url } from "./b64";

// 受付で読み取るQRの中身:  TP1.<家族枠ID>.<行事ID>.<発行時刻(秒)>.<署名>
// 署名対象:               TP1|<家族枠ID>|<行事ID>|<発行時刻>
export const TOKEN_PREFIX = "TP1";
export const TOKEN_MAX_AGE_SEC = 60;
export const TOKEN_REFRESH_SEC = 30;

export const ECDSA_PARAMS = { name: "ECDSA", namedCurve: "P-256" } as const;
export const ECDSA_SIGN = { name: "ECDSA", hash: "SHA-256" } as const;

export type PassToken = { slotId: string; eventId: string; ts: number; sig: string };

export function passMessage(slotId: string, eventId: string, ts: number): string {
  return `${TOKEN_PREFIX}|${slotId}|${eventId}|${ts}`;
}

export function formatPassToken(t: PassToken): string {
  return [TOKEN_PREFIX, t.slotId, t.eventId, t.ts, t.sig].join(".");
}

export function parsePassToken(raw: string): PassToken | null {
  const parts = raw.trim().split(".");
  if (parts.length !== 5 || parts[0] !== TOKEN_PREFIX) return null;
  const [, slotId, eventId, tsStr, sig] = parts;
  if (!/^s_[a-z0-9]{16}$/.test(slotId) || !/^e_[a-z0-9]{16}$/.test(eventId)) return null;
  if (!/^\d{9,11}$/.test(tsStr) || !/^[A-Za-z0-9_-]{80,100}$/.test(sig)) return null;
  return { slotId, eventId, ts: Number(tsStr), sig };
}

// 保護者アプリからのAPI呼び出しの署名:  API|<METHOD>|<path>|<発行時刻(秒)>|<本文のSHA-256（16進）。本文なしは空>
export const API_AUTH_SCHEME = "TPSig";
export const API_MAX_SKEW_SEC = 120;

export function apiMessage(method: string, path: string, ts: number, bodyHash = ""): string {
  return `API|${method.toUpperCase()}|${path}|${ts}|${bodyHash}`;
}

export async function signMessage(key: CryptoKey, message: string): Promise<string> {
  const sig = await crypto.subtle.sign(ECDSA_SIGN, key, new TextEncoder().encode(message));
  return toB64url(sig);
}

export async function importPublicJwk(jwk: JsonWebKey): Promise<CryptoKey> {
  return crypto.subtle.importKey("jwk", jwk, ECDSA_PARAMS, false, ["verify"]);
}

export async function verifyMessage(publicJwk: JsonWebKey, message: string, sigB64: string): Promise<boolean> {
  try {
    const key = await importPublicJwk(publicJwk);
    return await crypto.subtle.verify(ECDSA_SIGN, key, fromB64url(sigB64), new TextEncoder().encode(message));
  } catch {
    return false;
  }
}

/** 公開鍵として受け付けるJWKか（P-256の公開鍵だけ。秘密鍵の成分が入っていたら拒否） */
export function isPublicP256Jwk(v: unknown): v is JsonWebKey {
  if (!v || typeof v !== "object") return false;
  const j = v as Record<string, unknown>;
  return j.kty === "EC" && j.crv === "P-256" && typeof j.x === "string" && typeof j.y === "string" && !("d" in j);
}

// 紙のQR（設計書 9章）:  TPP1.<紙のID>.<秘密の値>
// スマホを使えない家庭のために、管理者が行事・家族枠ごとに印刷する。サーバーには秘密の値のハッシュだけを保存する。
export const PAPER_PREFIX = "TPP1";
export type PaperToken = { paperId: string; secret: string };

export function formatPaperToken(t: PaperToken): string {
  return [PAPER_PREFIX, t.paperId, t.secret].join(".");
}

export function parsePaperToken(raw: string): PaperToken | null {
  const parts = raw.trim().split(".");
  if (parts.length !== 3 || parts[0] !== PAPER_PREFIX) return null;
  const [, paperId, secret] = parts;
  if (!/^pp_[a-z0-9]{16}$/.test(paperId) || !/^[A-Za-z0-9_-]{22,64}$/.test(secret)) return null;
  return { paperId, secret };
}
