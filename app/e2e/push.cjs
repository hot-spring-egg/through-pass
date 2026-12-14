// 通しテスト：プッシュ通知（購読の登録・解除 → 年度初めの手続きの通知の作成 → 送信処理）
// 外部の通知サービスには送らない：送信の確認では、宛先を通知サービス以外（push.invalid）にして、送らずに宛先が消えることを確かめる。
// 準備：.dev.vars に `npm run vapid` の出力を入れ、`npx wrangler dev --test-scheduled` で動かす。データベースは初期化しておく
const { chromium, devices } = require("playwright");
const { execSync } = require("child_process");
const fs = require("fs");
const S = process.env.E2E_DIR || "/tmp/through-pass-e2e";
const BASE = process.env.BASE_URL || "http://localhost:8787";
fs.mkdirSync(`${S}/shots`, { recursive: true });

const log = (...a) => console.log("•", ...a);
function check(cond, msg) {
  if (!cond) throw new Error("CHECK FAILED: " + msg);
  log("OK", msg);
}
const jstDate = (d = 0) => new Date(Date.now() + 9 * 3600e3 + d * 86400e3).toISOString().slice(0, 10);
const today = jstDate();
const Y = Number(today.slice(5, 7)) >= 4 ? Number(today.slice(0, 4)) : Number(today.slice(0, 4)) - 1;
const sql = (q) => execSync(`npx wrangler d1 execute DB --local --command "${q}"`, { env: { ...process.env, WRANGLER_SEND_METRICS: "false" }, stdio: "pipe" }).toString();

/** 保護者のスマホの鍵で署名して API を呼ぶ（アプリの signedApi と同じ） */
async function signed(page, path, body) {
  return page.evaluate(
    async ({ path, body }) => {
      const db = await new Promise((ok) => {
        const r = indexedDB.open("through-pass", 1);
        r.onsuccess = () => ok(r.result);
      });
      const pass = await new Promise((ok) => {
        const r = db.transaction("passes").objectStore("passes").getAll();
        r.onsuccess = () => ok(r.result[0]);
      });
      const text = JSON.stringify(body);
      const hex = (b) => [...new Uint8Array(b)].map((x) => x.toString(16).padStart(2, "0")).join("");
      const b64 = (b) => btoa(String.fromCharCode(...new Uint8Array(b))).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
      const ts = Math.floor(Date.now() / 1000);
      const hash = hex(await crypto.subtle.digest("SHA-256", new TextEncoder().encode(text)));
      const sig = await crypto.subtle.sign({ name: "ECDSA", hash: "SHA-256" }, pass.key, new TextEncoder().encode(`API|POST|${path}|${ts}|${hash}`));
      const res = await fetch(path, { method: "POST", headers: { "content-type": "application/json", authorization: `TPSig ${pass.slotId}.${ts}.${b64(sig)}` }, body: text });
      return { status: res.status, json: await res.json() };
    },
    { path, body },
  );
}

(async () => {
  const browser = await chromium.launch();
  const admin = await (await browser.newContext({ viewport: { width: 1200, height: 900 } })).newPage();
  admin.on("dialog", (d) => d.accept());
  const cdp = await admin.context().newCDPSession(admin);
  await cdp.send("WebAuthn.enable");
  await cdp.send("WebAuthn.addVirtualAuthenticator", {
    options: { protocol: "ctap2", transport: "internal", hasResidentKey: true, hasUserVerification: true, isUserVerified: true, automaticPresenceSimulation: true },
  });
  await admin.goto(`${BASE}/staff`);
  await admin.fill("input[type=password]", "local-setup-token");
  await admin.click("text=パスキーを登録する");
  await admin.waitForURL("**/admin");

  // 名簿 → カード発行 → 2家族が登録
  fs.writeFileSync(`${S}/roster-push.csv`, "年,組,番号,兄弟グループ\n3,1,1,\n4,1,2,\n");
  await admin.click(".tabs >> text=取込");
  await admin.setInputFiles("input[name=roster]", `${S}/roster-push.csv`);
  await admin.click("button:has-text('確認する')");
  await admin.click("button:has-text('登録する')");
  await admin.waitForSelector("text=続けて「カード発行」で");
  await admin.click(".tabs >> text=カード発行");
  await admin.click("button:has-text('発行して印刷する')");
  await admin.waitForSelector("[data-testid=card-print]");
  const codes = await admin.locator("[data-testid=reg-code]").allInnerTexts();
  await admin.click("button:has-text('閉じる')");
  const parents = [];
  for (const code of [codes[0], codes[6]]) {
    const p = await (await browser.newContext({ ...devices["Pixel 7"] })).newPage();
    await p.goto(`${BASE}/join#${code}`);
    await p.click("button:has-text('このスマホを登録する')");
    await p.waitForSelector("text=登録が完了しました");
    parents.push(p);
  }
  log("OK two families registered");

  // ---- 購読 API
  const key = await parents[0].evaluate(async () => (await (await fetch("/api/push/key")).json()).publicKey);
  check(typeof key === "string" && key.length > 80, "VAPID public key is served");
  const keys = { p256dh: "BCVxsr7N_eNgVRqvHtD0zTZsEc6-VV-JvLexhqUzORcxaOzi6-AYWXvTBHm4bjyPjs7Vd8pZGH6SRpkNtoIAiw4", auth: "BTBZMqHH6r4Tts7J_aSIgg" };
  const bad = await signed(parents[0], "/api/push/subscribe", { endpoint: "https://evil.example.com/x", keys });
  check(bad.status === 400, "endpoints outside the browser push services are refused");
  const ok = await signed(parents[0], "/api/push/subscribe", { endpoint: "https://fcm.googleapis.com/fcm/send/e2e-not-sent", keys });
  check(ok.status === 200, "subscription stored");
  check(sql("SELECT COUNT(*) AS n FROM push_subscriptions").includes('"n": 1'), "one subscription in the database");
  await signed(parents[0], "/api/push/unsubscribe", {});
  check(sql("SELECT COUNT(*) AS n FROM push_subscriptions").includes('"n": 0'), "unsubscribe removes it");

  // 送信の確認用に、通知サービス以外の宛先を直接入れる（外部には送らない）
  sql(
    `INSERT INTO push_subscriptions (slot_id, endpoint, p256dh, auth, created_at) SELECT id, 'https://push.invalid/' || id, '${keys.p256dh}', '${keys.auth}', 'x' FROM guardian_slots WHERE status = 'active'`,
  );

  // ---- 年度初めの手続き：今日が開始日。通知の時刻は0時（すぐに作られる）
  await admin.click(".tabs >> text=年度初めの手続き");
  await admin.waitForSelector("text=通知を受け取れる家族：2 / 2");
  log("OK admin sees 2 families can receive notifications");
  await admin.fill("input[name=opening]", today);
  await admin.fill("input[name=entrance]", jstDate(5) <= `${Y + 1}-03-31` ? jstDate(5) : today);
  await admin.fill("input[name=deadline]", `${Y + 1}-03-31`);
  await admin.selectOption("label:has-text('通知の時刻') select", "6");
  await admin.click("button:has-text('保存')");
  await admin.waitForSelector("text=保存しました");
  if (new Date(Date.now() + 9 * 3600e3).getUTCHours() < 6) {
    console.log("（日本時間6時より前なので、通知の作成は確認しません）");
  } else {
    const res = await fetch(`${BASE}/cdn-cgi/handler/scheduled?cron=*/5+*+*+*+*`);
    check(res.ok, "scheduled job ran");
    const runs = sql("SELECT kind, devices FROM push_runs");
    check(runs.includes('"kind": "procedure-start"') && runs.includes('"devices": 2'), "start-of-year notification planned for 2 devices");
    check(sql("SELECT COUNT(*) AS n FROM push_queue").includes('"n": 0'), "queue drained");
    check(sql("SELECT COUNT(*) AS n FROM push_subscriptions").includes('"n": 0'), "invalid endpoints are dropped without sending");
    await fetch(`${BASE}/cdn-cgi/handler/scheduled?cron=*/5+*+*+*+*`);
    check(sql("SELECT COUNT(*) AS n FROM push_runs").includes('"n": 1'), "the same notification is planned only once a day");
    await admin.reload();
    await admin.click(".tabs >> text=年度初めの手続き");
    await admin.click("summary:has-text('送った通知')");
    check((await admin.innerText("details")).includes("手続きの開始　2台"), "admin sees the notification log");
    await admin.screenshot({ path: `${S}/shots/push-admin.png`, fullPage: true });
  }

  await browser.close();
  console.log("ALL PUSH E2E CHECKS PASSED");
})().catch((e) => {
  console.error(e);
  process.exit(1);
});
