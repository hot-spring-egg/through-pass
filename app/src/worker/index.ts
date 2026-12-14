import { Hono } from "hono";
import { HTTPException } from "hono/http-exception";
import { secureHeaders } from "hono/secure-headers";
import { admin } from "./admin";
import { purgeExpired } from "./retention";
import type { AppEnv, Env } from "./common";
import { familyApi } from "./family-api";
import { parent } from "./parent";
import { drainQueue, planToday, push } from "./push";
import { finalizeDueRenewals } from "./renewal";
import { scan } from "./scan";
import { staffAuth } from "./staff-auth";

const app = new Hono<AppEnv>();

app.use(
  "/api/*",
  secureHeaders({ referrerPolicy: "no-referrer", crossOriginResourcePolicy: "same-origin" }),
  async (c, next) => {
    await next();
    c.header("cache-control", "no-store");
  },
);

app.route("/api", parent);
app.route("/api", familyApi);
app.route("/api", push);
app.route("/api/staff", staffAuth);
app.route("/api/scan", scan);
app.route("/api/admin", admin);

app.notFound((c) => c.json({ error: "not_found", message: "見つかりません" }, 404));

app.onError((err, c) => {
  if (err instanceof HTTPException) return err.getResponse();
  console.error(err);
  return c.json({ error: "server_error", message: "サーバーでエラーが起きました" }, 500);
});

export default {
  fetch: app.fetch,
  /** 定期処理（wrangler.jsonc の triggers.crons。5分ごと）：年度更新の反映、通知の作成と送信 */
  async scheduled(_event: ScheduledController, env: Env, ctx: ExecutionContext) {
    ctx.waitUntil(
      (async () => {
        await finalizeDueRenewals(env.DB);
        await planToday(env);
        await drainQueue(env);
        await purgeExpired(env);
      })(),
    );
  },
} satisfies ExportedHandler<Env>;
