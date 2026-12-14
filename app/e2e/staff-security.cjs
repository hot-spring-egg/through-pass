// 通しテスト：職員のログインの保護（設計書 12.2）
// 新しい端末からのログインと、本人確認の失敗を、ほかの管理者の画面に出す。受付アカウントを行事のある日だけ使えるようにする。
// 準備：データベースを初期化して `npm run dev`（今日の行事がない状態から始める）
const { chromium } = require("playwright");
const { execSync } = require("child_process");
const fs = require("fs");
const S = process.env.E2E_DIR || "/tmp/through-pass-e2e";
const BASE = process.env.BASE_URL || "http://localhost:8787";
const shots = `${S}/shots`;
fs.mkdirSync(shots, { recursive: true });

const log = (...a) => console.log("•", ...a);
function check(cond, msg) {
  if (!cond) throw new Error("CHECK FAILED: " + msg);
  log("OK", msg);
}
const sql = (q) =>
  JSON.parse(
    execSync(`npx wrangler d1 execute DB --local --json --command "${q}"`, { env: { ...process.env, WRANGLER_SEND_METRICS: "false" }, stdio: "pipe" }).toString(),
  )[0].results;
function jstHHMM(offsetMin) {
  return new Date(Date.now() + 9 * 3600e3 + offsetMin * 60e3).toISOString().slice(11, 16);
}

async function device(browser) {
  const ctx = await browser.newContext({ viewport: { width: 1200, height: 900 } });
  const page = await ctx.newPage();
  page.on("dialog", (d) => d.accept());
  const cdp = await ctx.newCDPSession(page);
  await cdp.send("WebAuthn.enable");
  const { authenticatorId } = await cdp.send("WebAuthn.addVirtualAuthenticator", {
    options: { protocol: "ctap2", transport: "internal", hasResidentKey: true, hasUserVerification: true, isUserVerified: true, automaticPresenceSimulation: true },
  });
  return { ctx, page, cdp, authenticatorId };
}

async function invite(admin, role, label, eventDaysOnly) {
  await admin.click(".tabs >> text=職員");
  await admin.selectOption("select", { label: role });
  await admin.fill("input[placeholder=アカウント名]", label);
  if (role === "受付") {
    const box = admin.locator("input[name=eventDaysOnly]");
    check((await box.isChecked()) === true, "event-days-only is on by default for reception invites");
    if (!eventDaysOnly) await box.uncheck();
  }
  const before = await admin.locator("details code").textContent().catch(() => "");
  await admin.click("text=招待QRを発行");
  await admin.waitForFunction((b) => document.querySelector("details code")?.textContent !== b, before ?? "");
  return (await admin.locator("details code").textContent()).trim();
}

(async () => {
  const browser = await chromium.launch();
  const A = await device(browser);
  const admin = A.page;
  await admin.goto(`${BASE}/staff`);
  await admin.fill("input[type=password]", "local-setup-token");
  await admin.click("text=パスキーを登録する");
  await admin.waitForURL("**/admin");
  check(sql("SELECT COUNT(*) AS n FROM staff_devices")[0].n === 1, "setup remembers the first device");

  // 管理者1 と 受付端末1（行事の日だけ）を招待
  const urlAdmin = await invite(admin, "管理者", "管理者1", false);
  const B = await device(browser);
  await B.page.goto(urlAdmin);
  await B.page.click("text=パスキーを登録する");
  await B.page.waitForURL("**/admin");
  const urlRec = await invite(admin, "受付", "受付端末1", true);
  const R = await device(browser);
  await R.page.goto(urlRec);
  await R.page.click("text=パスキーを登録する");
  await R.page.waitForURL("**/scan");
  await R.page.waitForSelector(".notice.ng");
  check((await R.page.innerText(".notice.ng")).includes("行事のある日だけ"), "reception account is refused on a day without events");
  await R.page.screenshot({ path: `${shots}/security-reception-no-event.png` });
  check((await admin.locator("[data-testid=security-alerts]").count()) === 0, "no alerts after normal registrations");

  // ---- 管理者1 が別の端末（同じパスキー）からログイン → お知らせ
  const { credentials } = await B.cdp.send("WebAuthn.getCredentials", { authenticatorId: B.authenticatorId });
  const D = await device(browser);
  await D.cdp.send("WebAuthn.addCredential", { authenticatorId: D.authenticatorId, credential: credentials[0] });
  await D.page.goto(`${BASE}/staff`);
  await D.page.click("text=パスキーでログイン");
  await D.page.waitForURL("**/admin");
  log("OK admin logged in from a second device");
  await admin.reload();
  await admin.waitForSelector("[data-testid=security-alerts]");
  const t1 = await admin.innerText("[data-testid=security-alerts]");
  check(t1.includes("「管理者1」が新しい端末からログインしました"), "sysadmin sees the new-device login");
  await admin.screenshot({ path: `${shots}/security-alert.png` });
  await D.page.waitForSelector("[data-testid=security-alerts]");
  check((await D.page.innerText("[data-testid=security-alerts]")).includes("ほかの管理者が確認します"), "the account itself cannot dismiss its own alert");

  // 同じ端末からもう一度ログインしても、お知らせは増えない
  await D.page.evaluate(() => fetch("/api/staff/logout", { method: "POST", headers: { "content-type": "application/json" }, body: "{}" }));
  await D.page.goto(`${BASE}/staff`);
  await D.page.click("text=パスキーでログイン");
  await D.page.waitForURL("**/admin");
  check(sql("SELECT COUNT(*) AS n FROM security_alerts WHERE kind = 'new_device'")[0].n === 1, "a known device does not raise another alert");

  // ---- 本人確認の失敗 → お知らせ（回数をまとめる）
  await D.page.evaluate(() => fetch("/api/staff/logout", { method: "POST", headers: { "content-type": "application/json" }, body: "{}" }));
  // 本物のパスキーで署名し、署名を壊して送る（なりすましの試み）
  for (let i = 0; i < 2; i++) {
    const status = await D.page.evaluate(async () => {
      const b64u = (buf) => btoa(String.fromCharCode(...new Uint8Array(buf))).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
      const fromB64u = (s) => Uint8Array.from(atob(s.replace(/-/g, "+").replace(/_/g, "/")), (c) => c.charCodeAt(0));
      const post = (path, body) => fetch(path, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) });
      const { options, challengeId } = await (await post("/api/staff/login/options", {})).json();
      const cred = await navigator.credentials.get({ publicKey: { challenge: fromB64u(options.challenge), rpId: options.rpId, userVerification: "required" } });
      const sig = new Uint8Array(cred.response.signature);
      sig[sig.length - 1] ^= 0xff;
      const response = {
        id: cred.id,
        rawId: b64u(cred.rawId),
        type: "public-key",
        clientExtensionResults: {},
        response: {
          clientDataJSON: b64u(cred.response.clientDataJSON),
          authenticatorData: b64u(cred.response.authenticatorData),
          signature: b64u(sig),
          userHandle: cred.response.userHandle ? b64u(cred.response.userHandle) : undefined,
        },
      };
      return (await post("/api/staff/login/verify", { challengeId, response })).status;
    });
    check(status === 401, `forged login ${i + 1} is refused`);
  }
  const failed = sql("SELECT count FROM security_alerts WHERE kind = 'login_failed'");
  check(failed.length === 1 && failed[0].count === 2, "repeated failures are counted in one alert");
  await admin.reload();
  await admin.waitForSelector("[data-testid=security-alerts]:has-text('本人確認に失敗しました（2回')");
  log("OK sysadmin sees the failed logins");

  // 確認すると消える
  while ((await admin.locator("[data-testid=security-alerts] button:has-text('確認しました')").count()) > 0) {
    await admin.locator("[data-testid=security-alerts] button:has-text('確認しました')").first().click();
    await admin.waitForTimeout(300);
  }
  await admin.waitForSelector("[data-testid=security-alerts]", { state: "detached" });
  check(sql("SELECT COUNT(*) AS n FROM security_alerts WHERE ack_at IS NULL")[0].n === 0, "alerts are acknowledged");

  // ---- 今日の行事を公開すると、受付端末が使える
  await admin.click(".tabs >> text=行事");
  await admin.click("text=行事を作成");
  await admin.fill("label:has-text('行事名') input", "避難訓練の引き渡し");
  const rows = admin.locator("table tbody tr");
  await rows.nth(0).locator("input[type=time]").nth(0).fill(jstHHMM(-30));
  await rows.nth(0).locator("input[type=time]").nth(2).fill(jstHHMM(90));
  await admin.selectOption("label:has-text('状態') select", "published");
  await admin.click("button:has-text('保存')");
  await admin.waitForSelector("td:has-text('避難訓練の引き渡し')");
  await R.page.reload();
  await R.page.waitForSelector("h1:has-text('避難訓練の引き渡し')");
  check((await R.page.locator("text=行事のある日だけ").count()) === 0, "reception account works on an event day");

  // 行事を下書きに戻すと使えない → 「いつでも」にすると使える
  sql("UPDATE events SET status = 'draft'");
  await R.page.reload();
  await R.page.waitForSelector("text=行事のある日だけ");
  await admin.click(".tabs >> text=職員");
  await admin.click("button:has-text('いつでも使えるようにする')");
  await admin.waitForSelector("td:has-text('いつでも')");
  await R.page.reload();
  await R.page.waitForSelector("text=今日の公開中の行事はありません");
  check((await R.page.locator("text=行事のある日だけ").count()) === 0, "switching to any day lets the account work without events");

  await admin.click(".tabs >> text=操作ログ");
  await admin.waitForSelector("td:has-text('ログイン（新しい端末）')");
  await admin.waitForSelector("td:has-text('ログインのお知らせの確認')");
  log("OK audit log shows new-device login and acknowledgements");

  await browser.close();
  console.log("ALL STAFF SECURITY E2E CHECKS PASSED");
})().catch((e) => {
  console.error(e);
  process.exit(1);
});
