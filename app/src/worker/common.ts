import type { Context } from "hono";
import { HTTPException } from "hono/http-exception";

export type Env = {
  DB: D1Database;
  ASSETS: Fetcher;
  SCHOOL_NAME: string;
  ADMIN_ALLOWED_IPS: string;
  SETUP_TOKEN?: string;
};

export type Role = "sysadmin" | "admin" | "reception";
export type StaffCtx = { id: string; label: string; role: Role; sessionHash: string; authenticatedAt: string };

export type AppEnv = { Bindings: Env; Variables: { staff: StaffCtx } };
export type Ctx = Context<AppEnv>;

export function fail(status: 400 | 401 | 403 | 404 | 409 | 410 | 429, code: string, message: string): never {
  throw new HTTPException(status, { res: Response.json({ error: code, message }, { status }) });
}

// eslint-disable-next-line @typescript-eslint/no-explicit-any
export async function readJson<T = Record<string, unknown>>(c: Context<any>): Promise<T> {
  const ct = c.req.header("content-type") ?? "";
  if (!ct.includes("application/json")) fail(400, "bad_request", "JSON で送信してください");
  try {
    return (await c.req.json()) as T;
  } catch {
    fail(400, "bad_request", "JSON の形式が正しくありません");
  }
}

export function nowIso(): string {
  return new Date().toISOString();
}

export function addMinutesIso(min: number): string {
  return new Date(Date.now() + min * 60_000).toISOString();
}

export async function audit(c: Ctx, action: string, detail: Record<string, unknown> = {}): Promise<void> {
  const staff = c.get("staff");
  await c.env.DB.prepare("INSERT INTO audit_log (staff_id, staff_label, action, detail) VALUES (?, ?, ?, ?)")
    .bind(staff?.id ?? null, staff?.label ?? null, action, JSON.stringify(detail))
    .run();
}

/** 定数時間での文字列比較 */
export function safeEqual(a: string, b: string): boolean {
  const ea = new TextEncoder().encode(a);
  const eb = new TextEncoder().encode(b);
  let diff = ea.length ^ eb.length;
  for (let i = 0; i < Math.max(ea.length, eb.length); i++) diff |= (ea[i] ?? 0) ^ (eb[i] ?? 0);
  return diff === 0;
}
