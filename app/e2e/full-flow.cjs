// End-to-end: setup -> import -> event -> parent register -> QR -> reception scan (fake camera)
// 使い方は app/README.md の「通しテスト」を参照
const { chromium, devices } = require("playwright");
const fs = require("fs");
const { execSync } = require("child_process");
const S = process.env.E2E_DIR || "/tmp/through-pass-e2e";
const BASE = process.env.BASE_URL || "http://localhost:8787";
const codes = JSON.parse(fs.readFileSync(`${S}/codes.json`, "utf8"));
const shots = `${S}/shots`;
fs.mkdirSync(shots, { recursive: true });

function jstHHMM(offsetMin) {
  const d = new Date(Date.now() + 9 * 3600e3 + offsetMin * 60e3);
  return d.toISOString().slice(11, 16);
}
async function authenticator(page) {
  const cdp = await page.context().newCDPSession(page);
  await cdp.send("WebAuthn.enable");
  await cdp.send("WebAuthn.addVirtualAuthenticator", {
    options: { protocol: "ctap2", transport: "internal", hasResidentKey: true, hasUserVerification: true, isUserVerified: true, automaticPresenceSimulation: true },
  });
  return cdp;
}
const log = (...a) => console.log("•", ...a);
function check(cond, msg) {
  if (!cond) throw new Error("CHECK FAILED: " + msg);
  log("OK", msg);
}

async function parentRegister(browser, code, name) {
  const ctx = await browser.newContext({ ...devices["Pixel 7"] });
  const page = await ctx.newPage();
  await page.goto(`${BASE}/join#${code}`);
  check((await page.inputValue("input")) === code, `${name}: code prefilled from QR`);
  check(!page.url().includes("#"), `${name}: code removed from URL`);
  await page.click("button:has-text('このスマホを登録する')");
  await page.waitForSelector("text=登録が完了しました");
  await page.screenshot({ path: `${shots}/${name}-joined.png` });
  return { ctx, page };
}

async function qrToY4m(page, file) {
  await page.goto(`${BASE}/`);
  const qr = page.locator("[data-testid=pass-qr] svg");
  await qr.waitFor();
  await page.screenshot({ path: `${shots}/home-${file}.png` });
  const png = `${S}/${file}.png`;
  await page.locator("[data-testid=pass-qr]").screenshot({ path: png });
  execSync(`ffmpeg -loglevel error -y -loop 1 -i ${png} -vf "scale=480:480,pad=640:480:80:0:white,format=yuv420p" -t 6 -r 10 ${S}/${file}.y4m`);
  return `${S}/${file}.y4m`;
}

async function scanWith(y4m, storageState, name, after) {
  const b = await chromium.launch({
    args: ["--use-fake-device-for-media-stream", "--use-fake-ui-for-media-stream", `--use-file-for-fake-video-capture=${y4m}`],
  });
  const ctx = await b.newContext({ storageState, permissions: ["camera"], viewport: { width: 420, height: 900 } });
  const page = await ctx.newPage();
  await page.goto(`${BASE}/scan`);
  const res = page.locator("[data-testid=scan-result]");
  await res.waitFor({ timeout: 20000 });
  const text = await res.innerText();
  await page.screenshot({ path: `${shots}/scan-${name}.png` });
  if (after) await after(page);
  await b.close();
  return text;
}

(async () => {
  const browser = await chromium.launch();

  // ---- 1. 初期設定（システム管理者）
  const adminCtx = await browser.newContext({ viewport: { width: 1200, height: 900 } });
  const admin = await adminCtx.newPage();
  await authenticator(admin);
  await admin.goto(`${BASE}/staff`);
  await admin.fill("input[type=password]", "local-setup-token");
  await admin.click("text=パスキーを登録する");
  await admin.waitForURL("**/admin");
  await admin.waitForSelector("text=行事を作成");
  log("OK admin setup with passkey");

  // ---- 2. 取込
  await admin.click(".tabs >> text=取込");
  const dir = `${S}/e2e_out/${fs.readdirSync(`${S}/e2e_out`)[0]}/import`;
  await admin.setInputFiles("input[type=file][multiple]", ["families", "children", "guardian_slots", "invite_codes"].map((n) => `${dir}/${n}.csv`));
  await admin.click("button:has-text('取り込む')");
  await admin.waitForSelector("text=取り込みました");
  log("OK import:", await admin.locator(".notice.ok").innerText());

  // ---- 3. 行事（学年ごとの時間枠）
  await admin.click(".tabs >> text=行事");
  await admin.click("text=行事を作成");
  await admin.fill("label:has-text('行事名') input", "授業参観");
  await admin.selectOption("label:has-text('区分') select", "学年公開");
  const rows = admin.locator("table tbody tr");
  await rows.nth(0).locator("td").nth(0).locator("input").fill("1・2・5年");
  await rows.nth(0).locator("td").nth(1).locator("input").fill("1年、2年、5年");
  await rows.nth(0).locator("input[type=time]").nth(0).fill(jstHHMM(-30));
  await rows.nth(0).locator("input[type=time]").nth(1).fill(jstHHMM(30));
  await rows.nth(0).locator("input[type=time]").nth(2).fill(jstHHMM(60));
  await admin.click("text=時間枠を追加");
  await rows.nth(1).locator("td").nth(0).locator("input").fill("3・4年");
  await rows.nth(1).locator("td").nth(1).locator("input").fill("3年、4年");
  await rows.nth(1).locator("input[type=time]").nth(0).fill(jstHHMM(90));
  await rows.nth(1).locator("input[type=time]").nth(1).fill(jstHHMM(120));
  await rows.nth(1).locator("input[type=time]").nth(2).fill(jstHHMM(150));
  await admin.selectOption("label:has-text('状態') select", "published");
  await admin.check("text=退場時にもスキャンする");
  await admin.screenshot({ path: `${shots}/admin-event-edit.png`, fullPage: true });
  await admin.click("button:has-text('保存')");
  await admin.waitForSelector("td:has-text('授業参観')");
  log("OK event created");

  // ---- 4. 受付アカウントを招待
  await admin.click(".tabs >> text=職員");
  await admin.fill("input[placeholder=アカウント名]", "受付端末1");
  await admin.click("text=招待QRを発行");
  await admin.waitForSelector("details");
  await admin.click("summary");
  const inviteUrl = (await admin.locator("details code").innerText()).trim();
  await admin.screenshot({ path: `${shots}/admin-invite.png`, fullPage: true });
  check(inviteUrl.includes("/staff#invite="), "invite URL issued");

  const recCtx = await browser.newContext();
  const rec = await recCtx.newPage();
  await authenticator(rec);
  await rec.goto(inviteUrl);
  await rec.click("text=パスキーを登録する");
  await rec.waitForURL("**/scan");
  const recState = await recCtx.storageState();
  log("OK reception account registered via invite");

  // ---- 5. 保護者の登録
  const sib = await parentRegister(browser, codes["5年2組3"][0], "sibling-family");
  check((await sib.page.innerText("main")).includes("5年2組 3番、1年1組 2番"), "sibling family labels shown after join");
  const g3 = await parentRegister(browser, codes["3年2組15"][1], "grade3-family");

  // 同じコードはもう使えない
  const again = await browser.newContext();
  const ap = await again.newPage();
  await ap.goto(`${BASE}/join#${codes["5年2組3"][0]}`);
  await ap.click("button:has-text('このスマホを登録する')");
  await ap.waitForSelector(".notice.ng");
  check((await ap.innerText(".notice.ng")).includes("すでに使われています"), "used code rejected");

  // LINE アプリ内ブラウザでは登録させない
  const lineCtx = await browser.newContext({ userAgent: "Mozilla/5.0 (iPhone; CPU iPhone OS 17_0 like Mac OS X) AppleWebKit/605.1.15 Mobile/15E148 Line/14.0.0" });
  const lp = await lineCtx.newPage();
  await lp.goto(`${BASE}/join#${codes["1年1組1"][0]}`);
  check((await lp.innerText("main")).includes("LINE のアプリの中で開いています"), "in-app browser blocked");

  // ---- 6. 3年の家族：まだQRが出ない（受付前）
  await g3.page.goto(`${BASE}/`);
  await g3.page.waitForSelector("text=今日：授業参観");
  check((await g3.page.locator("[data-testid=pass-qr]").count()) === 0, "grade3 family: no QR before entry window");
  await g3.page.screenshot({ path: `${shots}/home-grade3-before.png` });

  // ---- 7. 兄弟の家族：QR → 受付で読み取り → 入校可
  const y1 = await qrToY4m(sib.page, "sib1");
  const r1 = await scanWith(y1, recState, "ok");
  check(r1.includes("入校可") && r1.includes("5年2組 3番・1年1組 2番") && r1.includes("家族1"), "scan OK for sibling family");

  // もう一度 → 入校済み（⚠）→ 許可して記録
  await sib.page.waitForTimeout(1500);
  const y2 = await qrToY4m(sib.page, "sib2");
  const r2 = await scanWith(y2, recState, "already", async (p) => {
    await p.click("text=許可して記録");
    await p.waitForSelector("[data-testid=scan-result]", { state: "detached" });
  });
  check(r2.includes("入校済みです"), "second scan warns already entered");

  // ---- 8. 管理画面：入校状況
  await admin.click(".tabs >> text=行事");
  await admin.click("button:has-text('入校状況')");
  await admin.waitForSelector("text=授業参観：入校状況");
  const stats = await admin.locator(".card table").innerText();
  await admin.screenshot({ path: `${shots}/admin-stats.png`, fullPage: true });
  check(/1・2・5年\s+1\s+1/.test(stats), `stats count entered=1 inside=1 (${stats.replace(/\s+/g, " ")})`);

  // ---- 9. 本人確認の期限切れ → 家族枠の無効化で再確認（パスキー）
  execSync(`WRANGLER_SEND_METRICS=false npx wrangler d1 execute DB --local --command "UPDATE sessions SET authenticated_at='2000-01-01T00:00:00.000Z'" 2>&1 | tail -1`);
  await admin.click(".tabs >> text=家族枠");
  await admin.selectOption("main select", { label: "3年2組（1人）" });
  await admin.waitForSelector("td:has-text('15番')");
  admin.once("dialog", (d) => d.accept());
  await admin.locator("tr:has-text('15番') button:has-text('無効化')").nth(1).click();
  await admin.waitForSelector("tr:has-text('15番') .pill.ng");
  await admin.screenshot({ path: `${shots}/admin-families.png`, fullPage: true });
  log("OK slot disabled after passkey re-auth");
  await g3.page.goto(`${BASE}/`);
  await g3.page.waitForSelector(".notice.ng");
  check((await g3.page.innerText(".notice.ng")).includes("この端末は無効です"), "disabled device sees message");

  // ---- 10. 操作ログ
  await admin.click(".tabs >> text=操作ログ");
  await admin.waitForSelector("td:has-text('家族枠の無効化')");
  await admin.screenshot({ path: `${shots}/admin-audit.png`, fullPage: true });
  log("OK audit log shows actions");

  // ---- 11. ログインし直し（パスキー）
  const reCtx = await browser.newContext();
  const rp = await reCtx.newPage();
  const cdp = await authenticator(rp);
  // 受付端末のパスキーを別の端末にコピーしたことにはしない：未登録のパスキーではログインできない
  await rp.goto(`${BASE}/staff`);
  await rp.click("text=パスキーでログイン");
  await rp.waitForSelector(".notice.ng", { timeout: 10000 }).catch(() => {});
  check((await rp.locator(".notice.ng").innerText()).includes("パスキーの確認が取り消され"), "login refused without a registered passkey");
  void cdp;

  await browser.close();
  console.log("ALL E2E CHECKS PASSED");
})().catch((e) => {
  console.error(e);
  process.exit(1);
});
