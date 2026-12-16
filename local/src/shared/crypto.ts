import { fromB64url, toB64url } from "./b64";
import { isClass, isGrade, isGuardianSlot, isNumber, seatLabel, type Seat } from "./roster";

// サーバーを使わない来校パスの署名。
//  - 学校の鍵（ECDSA P-256）で、児童の番号と保護者の鍵を結びつけた「証明」に署名する。
//  - 保護者のスマホは、カードから読み取った保護者の鍵で、時刻に署名したQRを出す。
//  - 受付は、最初に読み込んだ行事設定で登録した学校の公開鍵だけで、通信なしに確かめる。
//    （学校の公開鍵はコードに入れない。登録のときは、管理画面と受付で「確認番号」が同じか確かめる）

export const EC_PARAMS = { name: "ECDSA", namedCurve: "P-256" } as const;
export const SIGN_PARAMS = { name: "ECDSA", hash: "SHA-256" } as const;

const enc = new TextEncoder();
const CERT_DOMAIN = enc.encode("TPL-CERT-1");
const EVENT_DOMAIN = enc.encode("TPL-EVENT-1");

export const CERT_VERSION = 1;
const BODY_LEN = 75; // version 1 + 年度 2 + 学年 1 + 組 1 + 番号 1 + 保護者 1 + 発行日時 4 + 公開鍵 64
export const CERT_LEN = BODY_LEN + 64;
const D_LEN = 32;

/** カードに書く内容（年度・番号・何人目の保護者か・発行日時） */
export type CardInfo = Seat & { year: number; slot: number; issued: number };
export type Cert = CardInfo & { publicKey: Uint8Array<ArrayBuffer>; bytes: Uint8Array<ArrayBuffer>; b64: string };

export function cardLabel(c: CardInfo): string {
  return `${c.year}年度 ${seatLabel(c)} 保護者${c.slot}`;
}

function concat(...parts: Uint8Array[]): Uint8Array<ArrayBuffer> {
  const out = new Uint8Array(new ArrayBuffer(parts.reduce((n, p) => n + p.length, 0)));
  let o = 0;
  for (const p of parts) {
    out.set(p, o);
    o += p.length;
  }
  return out;
}

function encodeBody(info: CardInfo, publicKey: Uint8Array): Uint8Array<ArrayBuffer> {
  if (publicKey.length !== 64) throw new Error("公開鍵の長さが正しくありません");
  const b = new Uint8Array(new ArrayBuffer(BODY_LEN));
  const v = new DataView(b.buffer);
  b[0] = CERT_VERSION;
  v.setUint16(1, info.year);
  b[3] = info.grade;
  b[4] = info.class;
  b[5] = info.number;
  b[6] = info.slot;
  v.setUint32(7, info.issued);
  b.set(publicKey, 11);
  return b;
}

/** 証明の形だけを読む（署名は確かめない） */
export function parseCert(bytes: Uint8Array<ArrayBuffer>): Cert | null {
  if (bytes.length !== CERT_LEN || bytes[0] !== CERT_VERSION) return null;
  const v = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const c: Cert = {
    year: v.getUint16(1),
    grade: bytes[3],
    class: bytes[4],
    number: bytes[5],
    slot: bytes[6],
    issued: v.getUint32(7),
    publicKey: bytes.slice(11, 75),
    bytes,
    b64: toB64url(bytes),
  };
  if (c.year < 2000 || c.year > 2200 || !isGrade(c.grade) || !isClass(c.class) || !isNumber(c.number) || !isGuardianSlot(c.slot)) return null;
  return c;
}

/** 学校の公開鍵（x‖y の64バイトを base64url にした文字列）を読み込む */
export async function importSchoolPublicKey(b64: string): Promise<CryptoKey> {
  const raw = fromB64url(b64.trim());
  if (raw.length !== 64) throw new Error("学校の公開鍵の形式が正しくありません");
  return crypto.subtle.importKey("raw", concat(new Uint8Array([4]), raw), EC_PARAMS, false, ["verify"]);
}

async function importRawPublic(pub64: Uint8Array): Promise<CryptoKey> {
  return crypto.subtle.importKey("raw", concat(new Uint8Array([4]), pub64), EC_PARAMS, false, ["verify"]);
}

export async function signCert(schoolKey: CryptoKey, info: CardInfo, publicKey: Uint8Array): Promise<Uint8Array<ArrayBuffer>> {
  const body = encodeBody(info, publicKey);
  const sig = new Uint8Array(await crypto.subtle.sign(SIGN_PARAMS, schoolKey, concat(CERT_DOMAIN, body)));
  return concat(body, sig);
}

/** 学校の署名を確かめて証明を読む。偽物なら null */
export async function verifyCert(schoolPub: CryptoKey, bytes: Uint8Array<ArrayBuffer>): Promise<Cert | null> {
  const c = parseCert(bytes);
  if (!c) return null;
  const ok = await crypto.subtle.verify(SIGN_PARAMS, schoolPub, bytes.slice(BODY_LEN), concat(CERT_DOMAIN, bytes.slice(0, BODY_LEN)));
  return ok ? c : null;
}

/** 証明のID（同じカードかどうかの区別に使う） */
export async function certId(bytes: Uint8Array<ArrayBuffer>): Promise<string> {
  return toB64url(await crypto.subtle.digest("SHA-256", bytes)).slice(0, 16);
}

// ---- 登録カード（証明 + 保護者の秘密鍵）

export type CardSecret = { cert: Uint8Array<ArrayBuffer>; d: Uint8Array<ArrayBuffer> };

/** 学校の鍵で、保護者1人分のカードを作る（保護者の鍵はここで新しく作る） */
export async function issueCard(schoolKey: CryptoKey, info: CardInfo): Promise<string> {
  const pair = (await crypto.subtle.generateKey(EC_PARAMS, true, ["sign", "verify"])) as CryptoKeyPair;
  const jwk = await crypto.subtle.exportKey("jwk", pair.privateKey);
  const pub = concat(fromB64url(jwk.x!), fromB64url(jwk.y!));
  const cert = await signCert(schoolKey, info, pub);
  return toB64url(concat(cert, fromB64url(jwk.d!)));
}

/** カードのQRのURL（# の後ろはブラウザの外に送られない） */
export function cardUrl(appBase: string, payload: string): string {
  return `${appBase}#k=${payload}`;
}

/** カードのQR（URL、または #k= の後ろだけ）から中身を取り出す */
export function parseCardPayload(text: string): CardSecret | null {
  const m = /(?:#k=|^)([A-Za-z0-9_-]{200,})$/.exec(text.trim());
  if (!m) return null;
  try {
    const raw = fromB64url(m[1]);
    if (raw.length !== CERT_LEN + D_LEN) return null;
    return { cert: raw.slice(0, CERT_LEN), d: raw.slice(CERT_LEN) };
  } catch {
    return null;
  }
}

/** カードの秘密鍵をスマホに取り込む（取り出し不可にする） */
export async function importCardKey(card: CardSecret): Promise<CryptoKey> {
  const c = parseCert(card.cert);
  if (!c) throw new Error("カードの形式が正しくありません");
  const jwk: JsonWebKey = {
    kty: "EC",
    crv: "P-256",
    x: toB64url(c.publicKey.slice(0, 32)),
    y: toB64url(c.publicKey.slice(32)),
    d: toB64url(card.d),
  };
  return crypto.subtle.importKey("jwk", jwk, EC_PARAMS, false, ["sign"]);
}

// ---- 行事の日に見せるQR（30秒ごとに変わる）

export const PASS_PREFIX = "TL1";
export const PASS_REFRESH_SEC = 30;
/** スマホと受付の時計のずれ・表示してから読み取るまでの時間を見込む */
export const PASS_MAX_SKEW_SEC = 120;

function passMessage(certB64: string, ts: number): Uint8Array<ArrayBuffer> {
  return enc.encode(`${PASS_PREFIX}|${certB64}|${ts}`);
}

export async function makePassToken(key: CryptoKey, certB64: string, ts: number): Promise<string> {
  const sig = await crypto.subtle.sign(SIGN_PARAMS, key, passMessage(certB64, ts));
  return `${PASS_PREFIX}.${certB64}.${ts}.${toB64url(sig)}`;
}

export type ScannedPass = { kind: "app"; cert: Cert; ts: number } | { kind: "card"; cert: Cert; ts: null };

/**
 * 受付で読み取った文字列を確かめる。
 *  - スマホのQR：学校の署名 + 保護者の鍵の署名（時刻の確認は判定で行う）
 *  - 紙の登録カード：学校の署名だけ
 */
export async function verifyScanned(schoolPub: CryptoKey, text: string): Promise<ScannedPass | null> {
  const t = text.trim();
  if (t.startsWith(`${PASS_PREFIX}.`)) {
    const parts = t.split(".");
    if (parts.length !== 4 || !/^\d{1,12}$/.test(parts[2])) return null;
    try {
      const cert = await verifyCert(schoolPub, fromB64url(parts[1]));
      if (!cert) return null;
      const ts = Number(parts[2]);
      const ok = await crypto.subtle.verify(SIGN_PARAMS, await importRawPublic(cert.publicKey), fromB64url(parts[3]), passMessage(parts[1], ts));
      return ok ? { kind: "app", cert, ts } : null;
    } catch {
      return null;
    }
  }
  const card = parseCardPayload(t);
  if (card) {
    const cert = await verifyCert(schoolPub, card.cert);
    return cert ? { kind: "card", cert, ts: null } : null;
  }
  return null;
}

// ---- 学校の公開鍵の確認番号（管理画面と受付の端末で見比べる）

const FP_ALPHABET = "ABCDEFGHJKLMNPQRSTUVWXYZ23456789";

/** 「ABCD-EFGH」の形。公開鍵が違えば、ほぼ確実に違う番号になる */
export async function keyFingerprint(publicKeyB64: string): Promise<string> {
  const h = new Uint8Array(await crypto.subtle.digest("SHA-256", fromB64url(publicKeyB64)));
  let s = "";
  for (let i = 0; i < 8; i++) s += FP_ALPHABET[h[i] % 32];
  return `${s.slice(0, 4)}-${s.slice(4)}`;
}

// ---- 行事の設定（学校の鍵で署名して、受付の端末に読み込ませる）

export const EVENT_PREFIX = "TLE1";

/** 行事設定：TLE1.<学校の公開鍵>.<中身>.<署名> */
export async function signPayload(schoolKey: CryptoKey, publicKeyB64: string, json: string): Promise<string> {
  const body = enc.encode(json);
  const sig = await crypto.subtle.sign(SIGN_PARAMS, schoolKey, concat(EVENT_DOMAIN, body));
  return `${EVENT_PREFIX}.${publicKeyB64}.${toB64url(body)}.${toB64url(sig)}`;
}

/**
 * 署名を確かめて、署名した学校の公開鍵と中身（JSON の文字列）を返す。偽物なら null。
 * 公開鍵が受付の端末に登録したものと同じかどうかは、呼び出す側で確かめる。
 */
export async function verifyPayload(token: string): Promise<{ publicKey: string; json: string } | null> {
  const parts = token.trim().split(".");
  if (parts.length !== 4 || parts[0] !== EVENT_PREFIX) return null;
  try {
    const pub = await importSchoolPublicKey(parts[1]);
    const body = fromB64url(parts[2]);
    const ok = await crypto.subtle.verify(SIGN_PARAMS, pub, fromB64url(parts[3]), concat(EVENT_DOMAIN, body));
    return ok ? { publicKey: parts[1], json: new TextDecoder().decode(body) } : null;
  } catch {
    return null;
  }
}
