import {
  generateAuthenticationOptions,
  generateRegistrationOptions,
  verifyAuthenticationResponse,
  verifyRegistrationResponse,
} from "@simplewebauthn/server";
import { Hono } from "hono";
import { deleteCookie, getCookie, setCookie } from "hono/cookie";
import { createMiddleware } from "hono/factory";
import { fromB64url, randomB64url, randomId, sha256Hex, toB64url } from "../shared/b64";
import { jstNow } from "../shared/time";
import { addMinutesIso, audit, fail, nowIso, readJson, safeEqual, type AppEnv, type Ctx, type Role, type StaffCtx } from "./common";

// 職員のパスキー認証（設計書 12.2）

export const SESSION_COOKIE = "tp_staff";
/** ログインに使った端末を見分けるための値（ランダム。端末の情報は使わない） */
export const DEVICE_COOKIE = "tp_device";
const DEVICE_DAYS = 400;
const IDLE_MINUTES = 30;
const MAX_SESSION_HOURS = 12;
export const FRESH_MINUTES = 5;
const CHALLENGE_MINUTES = 5;
export const INVITE_MINUTES = 10;
const RP_NAME = "through-pass 来校パス";

function rp(c: Ctx) {
  const url = new URL(c.req.url);
  return { rpID: url.hostname, origin: url.origin };
}

// ---------------------------------------------------------------- セッション

async function startSession(c: Ctx, staffId: string): Promise<void> {
  const token = randomB64url(32);
  const now = nowIso();
  await c.env.DB.prepare("INSERT INTO sessions (id_hash, staff_id, created_at, last_seen_at, authenticated_at) VALUES (?, ?, ?, ?, ?)")
    .bind(await sha256Hex(token), staffId, now, now, now)
    .run();
  setCookie(c, SESSION_COOKIE, token, {
    httpOnly: true,
    secure: secureCookie(c),
    sameSite: "Strict",
    path: "/",
    maxAge: MAX_SESSION_HOURS * 3600,
  });
}

async function loadSession(c: Ctx): Promise<StaffCtx | null> {
  const token = getCookie(c, SESSION_COOKIE);
  if (!token) return null;
  const hash = await sha256Hex(token);
  const row = await c.env.DB
    .prepare(
      `SELECT s.id_hash, s.created_at, s.last_seen_at, s.authenticated_at, st.id, st.label, st.role, st.status, st.event_days_only
         FROM sessions s JOIN staff st ON st.id = s.staff_id WHERE s.id_hash = ?`,
    )
    .bind(hash)
    .first<{
      id_hash: string;
      created_at: string;
      last_seen_at: string;
      authenticated_at: string;
      id: string;
      label: string;
      role: Role;
      status: string;
      event_days_only: number;
    }>();
  if (!row) return null;
  const now = Date.now();
  const idle = now - Date.parse(row.last_seen_at) > IDLE_MINUTES * 60_000;
  const tooOld = now - Date.parse(row.created_at) > MAX_SESSION_HOURS * 3600_000;
  if (idle || tooOld || row.status !== "active") {
    await c.env.DB.prepare("DELETE FROM sessions WHERE id_hash = ?").bind(hash).run();
    return null;
  }
  if (now - Date.parse(row.last_seen_at) > 30_000) {
    await c.env.DB.prepare("UPDATE sessions SET last_seen_at = ? WHERE id_hash = ?").bind(nowIso(), hash).run();
  }
  return {
    id: row.id,
    label: row.label,
    role: row.role,
    sessionHash: hash,
    authenticatedAt: row.authenticated_at,
    eventDaysOnly: row.role === "reception" && row.event_days_only === 1,
  };
}

/** 行事のある日だけ使える受付アカウント：今日、公開中の行事があるか */
async function checkEventDay(c: Ctx, eventDaysOnly: boolean | undefined): Promise<void> {
  if (!eventDaysOnly) return;
  const ev = await c.env.DB.prepare("SELECT 1 FROM events WHERE status = 'published' AND date = ? LIMIT 1").bind(jstNow().date).first();
  if (!ev) fail(403, "not_event_day", "このアカウントは行事のある日だけ使えます。今日は公開中の行事がありません");
}

// ---------------------------------------------------------------- 端末とお知らせ

function secureCookie(c: Ctx): boolean {
  const u = new URL(c.req.url);
  return u.protocol === "https:" || u.hostname === "localhost";
}

/** 管理者の画面に出すお知らせ。同じ種類・同じアカウントの未確認のお知らせが1時間以内にあれば、回数を増やす */
async function raiseAlert(c: Ctx, kind: "new_device" | "login_failed" | "login_unknown", staffId: string | null, label: string | null): Promise<void> {
  const db = c.env.DB;
  const since = new Date(Date.now() - 3600_000).toISOString();
  if (kind !== "new_device") {
    const r = await db
      .prepare("UPDATE security_alerts SET count = count + 1, last_at = ? WHERE kind = ? AND staff_id IS ? AND ack_at IS NULL AND last_at >= ?")
      .bind(nowIso(), kind, staffId, since)
      .run();
    if (r.meta.changes > 0) return;
  }
  await db.prepare("INSERT INTO security_alerts (kind, staff_id, staff_label) VALUES (?, ?, ?)").bind(kind, staffId, label).run();
}

/**
 * この端末を覚える。ログインのときは、知らない端末ならお知らせを出す
 * （前に覚えた端末が1つもないアカウントは、最初の端末として覚えるだけ）
 */
async function rememberDevice(c: Ctx, staffId: string, label: string, alertIfNew: boolean): Promise<boolean> {
  const db = c.env.DB;
  let token = getCookie(c, DEVICE_COOKIE);
  if (!token || !/^[A-Za-z0-9_-]{32,64}$/.test(token)) {
    token = randomB64url(32);
    setCookie(c, DEVICE_COOKIE, token, { httpOnly: true, secure: secureCookie(c), sameSite: "Strict", path: "/", maxAge: DEVICE_DAYS * 86400 });
  }
  const hash = await sha256Hex(token);
  const now = nowIso();
  const known = await db.prepare("SELECT 1 FROM staff_devices WHERE staff_id = ? AND device_hash = ?").bind(staffId, hash).first();
  if (known) {
    await db.prepare("UPDATE staff_devices SET last_seen = ? WHERE staff_id = ? AND device_hash = ?").bind(now, staffId, hash).run();
    return false;
  }
  const any = await db.prepare("SELECT 1 FROM staff_devices WHERE staff_id = ? LIMIT 1").bind(staffId).first();
  await db.prepare("INSERT INTO staff_devices (staff_id, device_hash, first_seen, last_seen) VALUES (?, ?, ?, ?)").bind(staffId, hash, now, now).run();
  if (!alertIfNew || !any) return false;
  await raiseAlert(c, "new_device", staffId, label);
  return true;
}

/** 状態を変える職員APIは、同じオリジンからの呼び出しだけを受け付ける */
function checkOrigin(c: Ctx): void {
  if (c.req.method === "GET" || c.req.method === "HEAD") return;
  const origin = c.req.header("origin");
  if (origin && origin !== new URL(c.req.url).origin) fail(403, "bad_origin", "不正なリクエストです");
}

export function requireStaff(roles: Role[]) {
  return createMiddleware<AppEnv>(async (c, next) => {
    checkOrigin(c);
    const staff = await loadSession(c);
    if (!staff) fail(401, "login_required", "ログインしてください");
    if (!roles.includes(staff.role)) fail(403, "forbidden", "この操作を行う権限がありません");
    await checkEventDay(c, staff.eventDaysOnly);
    c.set("staff", staff);
    await next();
  });
}

/** 重要な操作の直前に、もう一度本人確認を求める */
export const requireFresh = createMiddleware<AppEnv>(async (c, next) => {
  const staff = c.get("staff");
  if (Date.now() - Date.parse(staff.authenticatedAt) > FRESH_MINUTES * 60_000) {
    fail(401, "reauth_required", "本人確認が必要です");
  }
  await next();
});

// ---------------------------------------------------------------- チャレンジ

async function saveChallenge(c: Ctx, challenge: string, purpose: string, data: Record<string, unknown> = {}): Promise<string> {
  const id = randomId("ch_");
  const db = c.env.DB;
  await db.batch([
    db.prepare("DELETE FROM webauthn_challenges WHERE expires_at < ?").bind(nowIso()),
    db.prepare("INSERT INTO webauthn_challenges (id, challenge, purpose, data, expires_at) VALUES (?, ?, ?, ?, ?)")
      .bind(id, challenge, purpose, JSON.stringify(data), addMinutesIso(CHALLENGE_MINUTES)),
  ]);
  return id;
}

async function takeChallenge(c: Ctx, id: unknown, purpose: string): Promise<{ challenge: string; data: Record<string, unknown> }> {
  if (typeof id !== "string") fail(400, "bad_request", "challengeId が必要です");
  const row = await c.env.DB.prepare("DELETE FROM webauthn_challenges WHERE id = ? AND purpose = ? RETURNING challenge, data, expires_at")
    .bind(id, purpose)
    .first<{ challenge: string; data: string; expires_at: string }>();
  if (!row || row.expires_at < nowIso()) fail(400, "challenge_expired", "時間切れです。もう一度やり直してください");
  return { challenge: row.challenge, data: JSON.parse(row.data) };
}

// ---------------------------------------------------------------- 登録（初期設定・招待）

async function registrationOptions(c: Ctx, label: string, purpose: string, data: Record<string, unknown>) {
  const { rpID } = rp(c);
  const options = await generateRegistrationOptions({
    rpName: RP_NAME,
    rpID,
    userName: label,
    userDisplayName: label,
    attestationType: "none",
    authenticatorSelection: { residentKey: "required", userVerification: "required" },
    supportedAlgorithmIDs: [-7, -8, -257],
  });
  const challengeId = await saveChallenge(c, options.challenge, purpose, data);
  return { options, challengeId };
}

async function verifyRegistration(c: Ctx, challenge: string, response: unknown) {
  const { rpID, origin } = rp(c);
  try {
    const v = await verifyRegistrationResponse({
      response: response as Parameters<typeof verifyRegistrationResponse>[0]["response"],
      expectedChallenge: challenge,
      expectedOrigin: origin,
      expectedRPID: rpID,
      requireUserVerification: true,
    });
    if (!v.verified) fail(400, "passkey_failed", "パスキーの登録に失敗しました");
    return v.registrationInfo.credential;
  } catch (e) {
    if (e instanceof Error && "res" in e) throw e;
    fail(400, "passkey_failed", "パスキーの登録に失敗しました");
  }
}

async function createStaff(
  c: Ctx,
  label: string,
  role: Role,
  cred: { id: string; publicKey: Uint8Array; counter: number; transports?: string[] },
  eventDaysOnly = false,
) {
  const id = randomId("st_");
  const db = c.env.DB;
  await db.batch([
    db.prepare("INSERT INTO staff (id, label, role, event_days_only) VALUES (?, ?, ?, ?)").bind(id, label, role, role === "reception" && eventDaysOnly ? 1 : 0),
    db.prepare("INSERT INTO staff_credentials (id, staff_id, public_key, counter, transports) VALUES (?, ?, ?, ?, ?)")
      .bind(cred.id, id, toB64url(cred.publicKey), cred.counter, JSON.stringify(cred.transports ?? [])),
  ]);
  return id;
}

export function validLabel(v: unknown): v is string {
  return typeof v === "string" && v.trim().length >= 1 && v.trim().length <= 30;
}

export const staffAuth = new Hono<AppEnv>();

staffAuth.use("*", async (c, next) => {
  checkOrigin(c);
  await next();
});

staffAuth.get("/setup", async (c) => {
  const row = await c.env.DB.prepare("SELECT COUNT(*) AS n FROM staff").first<{ n: number }>();
  return c.json({ needsSetup: (row?.n ?? 0) === 0 });
});

/** 最初のシステム管理者を作る（職員が1人もいないときだけ） */
staffAuth.post("/setup/options", async (c) => {
  const body = await readJson<{ setupToken?: unknown; label?: unknown }>(c);
  const expected = c.env.SETUP_TOKEN ?? "";
  if (expected.length < 12) fail(403, "setup_disabled", "SETUP_TOKEN が設定されていません");
  if (typeof body.setupToken !== "string" || !safeEqual(body.setupToken, expected)) fail(403, "bad_setup_token", "初期設定の合言葉が違います");
  const row = await c.env.DB.prepare("SELECT COUNT(*) AS n FROM staff").first<{ n: number }>();
  if ((row?.n ?? 0) > 0) fail(409, "already_setup", "初期設定は完了しています");
  const label = validLabel(body.label) ? body.label.trim() : "システム管理者1";
  return c.json(await registrationOptions(c, label, "setup", { label }));
});

staffAuth.post("/setup/verify", async (c) => {
  const body = await readJson<{ challengeId?: unknown; response?: unknown }>(c);
  const { challenge, data } = await takeChallenge(c, body.challengeId, "setup");
  const cred = await verifyRegistration(c, challenge, body.response);
  const row = await c.env.DB.prepare("SELECT COUNT(*) AS n FROM staff").first<{ n: number }>();
  if ((row?.n ?? 0) > 0) fail(409, "already_setup", "初期設定は完了しています");
  const id = await createStaff(c, String(data.label), "sysadmin", cred);
  await startSession(c, id);
  await rememberDevice(c, id, String(data.label), false);
  c.set("staff", { id, label: String(data.label), role: "sysadmin", sessionHash: "", authenticatedAt: nowIso() });
  await audit(c, "staff.setup", { label: data.label });
  return c.json({ ok: true, role: "sysadmin" });
});

/** 招待QRからパスキーを登録する */
staffAuth.post("/invite/options", async (c) => {
  const body = await readJson<{ token?: unknown }>(c);
  if (typeof body.token !== "string") fail(400, "bad_request", "招待コードが必要です");
  const hash = await sha256Hex(body.token);
  const inv = await c.env.DB.prepare("SELECT role, label, expires_at, used_at FROM staff_invites WHERE token_hash = ?")
    .bind(hash)
    .first<{ role: Role; label: string; expires_at: string; used_at: string | null }>();
  if (!inv || inv.used_at || inv.expires_at < nowIso()) fail(410, "invite_invalid", "この招待は使えません（期限切れ、または使用済み）");
  const { options, challengeId } = await registrationOptions(c, inv.label, "invite", { inviteHash: hash });
  return c.json({ options, challengeId, label: inv.label, role: inv.role });
});

staffAuth.post("/invite/verify", async (c) => {
  const body = await readJson<{ challengeId?: unknown; response?: unknown }>(c);
  const { challenge, data } = await takeChallenge(c, body.challengeId, "invite");
  const cred = await verifyRegistration(c, challenge, body.response);
  const db = c.env.DB;
  const inv = await db
    .prepare("UPDATE staff_invites SET used_at = ? WHERE token_hash = ? AND used_at IS NULL AND expires_at >= ? RETURNING role, label, created_by, event_days_only")
    .bind(nowIso(), String(data.inviteHash), nowIso())
    .first<{ role: Role; label: string; created_by: string | null; event_days_only: number }>();
  if (!inv) fail(410, "invite_invalid", "この招待は使えません（期限切れ、または使用済み）");
  const taken = await db.prepare("SELECT 1 FROM staff WHERE label = ?").bind(inv.label).first();
  if (taken) fail(409, "label_taken", "同じ名前のアカウントがすでにあります");
  const id = await createStaff(c, inv.label, inv.role, cred, inv.event_days_only === 1);
  await startSession(c, id);
  await rememberDevice(c, id, inv.label, false);
  c.set("staff", { id, label: inv.label, role: inv.role, sessionHash: "", authenticatedAt: nowIso() });
  await audit(c, "staff.invite_accepted", { label: inv.label, role: inv.role });
  return c.json({ ok: true, role: inv.role });
});

// ---------------------------------------------------------------- ログイン・本人確認

async function verifyAssertion(c: Ctx, challenge: string, response: unknown, onlyStaffId?: string) {
  const resp = response as Parameters<typeof verifyAuthenticationResponse>[0]["response"];
  if (!resp || typeof resp !== "object" || typeof resp.id !== "string") fail(400, "bad_request", "認証の応答が正しくありません");
  const db = c.env.DB;
  const cred = await db
    .prepare(
      `SELECT c.id, c.public_key, c.counter, c.transports, s.id AS staff_id, s.label, s.role, s.status, s.event_days_only
         FROM staff_credentials c JOIN staff s ON s.id = c.staff_id WHERE c.id = ?`,
    )
    .bind(resp.id)
    .first<{
      id: string;
      public_key: string;
      counter: number;
      transports: string;
      staff_id: string;
      label: string;
      role: Role;
      status: string;
      event_days_only: number;
    }>();
  if (!cred) {
    await audit(c, "staff.login_failed", { reason: "unknown_credential" });
    await raiseAlert(c, "login_unknown", null, null);
    fail(401, "login_failed", "このパスキーは登録されていません");
  }
  if (cred.status !== "active") fail(403, "suspended", "このアカウントは停止されています");
  if (onlyStaffId && cred.staff_id !== onlyStaffId) fail(403, "wrong_account", "ログイン中のアカウントのパスキーを使ってください");
  const { rpID, origin } = rp(c);
  let verified = false;
  let newCounter = cred.counter;
  try {
    const v = await verifyAuthenticationResponse({
      response: resp,
      expectedChallenge: challenge,
      expectedOrigin: origin,
      expectedRPID: rpID,
      requireUserVerification: true,
      credential: { id: cred.id, publicKey: fromB64url(cred.public_key), counter: cred.counter, transports: JSON.parse(cred.transports || "[]") },
    });
    verified = v.verified;
    newCounter = v.authenticationInfo.newCounter;
  } catch {
    verified = false;
  }
  if (!verified) {
    c.set("staff", { id: cred.staff_id, label: cred.label, role: cred.role, sessionHash: "", authenticatedAt: "" });
    await audit(c, "staff.login_failed", { reason: "verification_failed" });
    await raiseAlert(c, "login_failed", cred.staff_id, cred.label);
    fail(401, "login_failed", "本人確認に失敗しました");
  }
  await db.prepare("UPDATE staff_credentials SET counter = ?, last_used_at = ? WHERE id = ?").bind(newCounter, nowIso(), cred.id).run();
  return { staffId: cred.staff_id, label: cred.label, role: cred.role, eventDaysOnly: cred.role === "reception" && cred.event_days_only === 1 };
}

staffAuth.post("/login/options", async (c) => {
  const options = await generateAuthenticationOptions({ rpID: rp(c).rpID, userVerification: "required" });
  return c.json({ options, challengeId: await saveChallenge(c, options.challenge, "login") });
});

staffAuth.post("/login/verify", async (c) => {
  const body = await readJson<{ challengeId?: unknown; response?: unknown }>(c);
  const { challenge } = await takeChallenge(c, body.challengeId, "login");
  const who = await verifyAssertion(c, challenge, body.response);
  await checkEventDay(c, who.eventDaysOnly);
  await startSession(c, who.staffId);
  c.set("staff", { id: who.staffId, label: who.label, role: who.role, sessionHash: "", authenticatedAt: nowIso() });
  const isNew = await rememberDevice(c, who.staffId, who.label, true);
  await audit(c, isNew ? "staff.login_new_device" : "staff.login");
  return c.json({ ok: true, role: who.role, label: who.label });
});

staffAuth.post("/reauth/options", requireStaff(["sysadmin", "admin", "reception"]), async (c) => {
  const staff = c.get("staff");
  const { results } = await c.env.DB.prepare("SELECT id, transports FROM staff_credentials WHERE staff_id = ?")
    .bind(staff.id)
    .all<{ id: string; transports: string }>();
  const options = await generateAuthenticationOptions({
    rpID: rp(c).rpID,
    userVerification: "required",
    allowCredentials: results.map((r) => ({ id: r.id, transports: JSON.parse(r.transports || "[]") })),
  });
  return c.json({ options, challengeId: await saveChallenge(c, options.challenge, "reauth", { staffId: staff.id }) });
});

staffAuth.post("/reauth/verify", requireStaff(["sysadmin", "admin", "reception"]), async (c) => {
  const staff = c.get("staff");
  const body = await readJson<{ challengeId?: unknown; response?: unknown }>(c);
  const { challenge } = await takeChallenge(c, body.challengeId, "reauth");
  await verifyAssertion(c, challenge, body.response, staff.id);
  await c.env.DB.prepare("UPDATE sessions SET authenticated_at = ? WHERE id_hash = ?").bind(nowIso(), staff.sessionHash).run();
  return c.json({ ok: true });
});

staffAuth.post("/logout", async (c) => {
  const token = getCookie(c, SESSION_COOKIE);
  if (token) await c.env.DB.prepare("DELETE FROM sessions WHERE id_hash = ?").bind(await sha256Hex(token)).run();
  deleteCookie(c, SESSION_COOKIE, { path: "/" });
  return c.json({ ok: true });
});

staffAuth.get("/me", requireStaff(["sysadmin", "admin", "reception"]), (c) => {
  const s = c.get("staff");
  const fresh = Date.now() - Date.parse(s.authenticatedAt) <= FRESH_MINUTES * 60_000;
  return c.json({ id: s.id, label: s.label, role: s.role, fresh, school: c.env.SCHOOL_NAME });
});
