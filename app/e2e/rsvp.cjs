// 通しテスト：事前申込（行事の設定 → 保護者の回答 → 受付の判定 → 申込状況 → 締切後）
// 使い方は app/README.md の「通しテスト」を参照（データベースを初期化してから実行する）
const { chromium, devices } = require("playwright");
const fs = require("fs");
const S = process.env.E2E_DIR || "/tmp/through-pass-e2e";
const BASE = process.env.BASE_URL || "http://localhost:8787";
const codes = JSON.parse(fs.readFileSync(`${S}/codes.json`, "utf8"));
const shots = `${S}/shots`;
fs.mkdirSync(shots, { recursive: true });

const log = (...a) => console.log("•", ...a);
function check(cond, msg) {
  if (!cond) throw new Error("CHECK FAILED: " + msg);
  log("OK", msg);
}
function jst(offsetMin) {
  return new Date(Date.now() + 9 * 3600e3 + offsetMin * 60e3).toISOString().slice(0, 16);
}
async function authenticator(page) {
  const cdp = await page.context().newCDPSession(page);
  await cdp.send("WebAuthn.enable");
  await cdp.send("WebAuthn.addVirtualAuthenticator", {
    options: { protocol: "ctap2", transport: "internal", hasResidentKey: true, hasUserVerification: true, isUserVerified: true, automaticPresenceSimulation: true },
  });
}
async function phone(browser, code) {
  const ctx = await browser.newContext({ ...devices["Pixel 7"] });
  const page = await ctx.newPage();
  page.on("dialog", (d) => d.accept());
  await page.goto(`${BASE}/join#${code}`);
  await page.click("button:has-text('このスマホを登録する')");
  await page.waitForSelector("text=登録が完了しました");
  await page.goto(`${BASE}/`);
  return page;
}
/** 保護者のスマホの鍵で、受付に見せるQRと同じ文字列を作る（カメラの代わり） */
async function passToken(page, eventId) {
  return page.evaluate(async (eventId) => {
    const db = await new Promise((ok, ng) => {
      const r = indexedDB.open("through-pass", 1);
      r.onsuccess = () => ok(r.result);
      r.onerror = () => ng(r.error);
    });
    const pass = await new Promise((ok) => {
      const r = db.transaction("passes").objectStore("passes").getAll();
      r.onsuccess = () => ok(r.result[0]);
    });
    const ts = Math.floor(Date.now() / 1000);
    const sig = new Uint8Array(
      await crypto.subtle.sign({ name: "ECDSA", hash: "SHA-256" }, pass.key, new TextEncoder().encode(`TP1|${pass.slotId}|${eventId}|${ts}`)),
    );
    const b64 = btoa(String.fromCharCode(...sig)).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
    return `TP1.${pass.slotId}.${eventId}.${ts}.${b64}`;
  }, eventId);
}
async function scan(admin, token, eventId) {
  return admin.evaluate(
    async ({ token, eventId }) => (await fetch("/api/scan", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ token, eventId }) })).json(),
    { token, eventId },
  );
}

(async () => {
  const browser = await chromium.launch();

  const admin = await (await browser.newContext({ viewport: { width: 1200, height: 900 } })).newPage();
  admin.on("dialog", (d) => d.accept());
  await authenticator(admin);
  await admin.goto(`${BASE}/staff`);
  await admin.fill("input[type=password]", "local-setup-token");
  await admin.click("text=パスキーを登録する");
  await admin.waitForURL("**/admin");
  await admin.click(".tabs >> text=取込");
  const dir = `${S}/e2e_out/${fs.readdirSync(`${S}/e2e_out`)[0]}/import`;
  await admin.setInputFiles("input[type=file][multiple]", ["families", "children", "guardian_slots", "invite_codes"].map((n) => `${dir}/${n}.csv`));
  await admin.click("button:has-text('取り込む')");
  await admin.waitForSelector("text=取り込みました");
  log("OK setup and import");

  // ---- 行事：申込制（今日、全校）
  await admin.click(".tabs >> text=行事");
  await admin.click("text=行事を作成");
  await admin.fill("label:has-text('行事名') input", "PTA説明会");
  await admin.selectOption("label:has-text('区分') select", "申込制");
  check(await admin.isChecked("text=事前申込が必要"), "template turns on RSVP");
  const row = admin.locator("table tbody tr").nth(0);
  await row.locator("input[type=time]").nth(0).fill(jst(-30).slice(11));
  await row.locator("input[type=time]").nth(2).fill(jst(90).slice(11));
  await admin.fill("input[name=rsvpDeadline]", `${jst(0).slice(0, 10)}T23:59`);
  await admin.selectOption("label:has-text('1家族あたりの入校上限') select", "2");
  await admin.selectOption("label:has-text('状態') select", "published");
  await admin.screenshot({ path: `${shots}/rsvp-admin-edit.png`, fullPage: true });
  await admin.click("button:has-text('保存')");
  await admin.waitForSelector("td:has-text('PTA説明会')");
  const eventId = (await admin.evaluate(async () => (await (await fetch("/api/admin/events")).json()).events[0].id));
  log("OK event created", eventId);

  // ---- 保護者の回答
  const a1 = await phone(browser, codes["3年2組15"][0]);
  await a1.waitForSelector("text=事前申込が必要な行事があります");
  await a1.selectOption("[data-testid=rsvp] select", "1");
  await a1.click("[data-testid=rsvp] button:has-text('参加する')");
  await a1.waitForSelector("text=参加する（1人）");
  await a1.screenshot({ path: `${shots}/rsvp-parent.png`, fullPage: true });
  check(!(await a1.isVisible("text=事前申込が必要な行事があります")), "family A answered: attending, 1 person");

  // 同じ家族のもう1台にも回答が出る
  const a2 = await phone(browser, codes["3年2組15"][1]);
  await a2.waitForSelector("[data-testid=rsvp]");
  check((await a2.innerText("[data-testid=rsvp]")).includes("参加する（1人）"), "the answer is shared within the family");

  const b = await phone(browser, codes["1年1組1"][0]);
  await b.click("[data-testid=rsvp] button:has-text('参加しない')");
  await b.waitForSelector("text=事前申込：参加しない");
  log("OK family B answered: not attending");

  const c = await phone(browser, codes["5年2組3"][0]);
  await c.waitForSelector("text=事前申込が必要な行事があります");
  log("OK family C has not answered");

  // ---- 受付の判定
  const r1 = await scan(admin, await passToken(a1, eventId), eventId);
  check(r1.level === "ok", "attending family enters");
  const r2 = await scan(admin, await passToken(a2, eventId), eventId);
  check(r2.level === "warn" && r2.codes.includes("rsvp_people"), "second person over the RSVP count is a staff decision");
  const r3 = await scan(admin, await passToken(b, eventId), eventId);
  check(r3.level === "warn" && r3.codes.includes("rsvp_declined"), "declined family is a staff decision");
  const r4 = await scan(admin, await passToken(c, eventId), eventId);
  check(r4.level === "warn" && r4.codes.includes("no_rsvp") && r4.messages.includes("申込がありません"), "unanswered family is a staff decision");

  // ---- 申込状況
  await admin.click("tr:has-text('PTA説明会') button:has-text('申込状況')");
  await admin.waitForSelector("[data-testid=rsvp-summary]");
  const total = await admin.locator("[data-testid=rsvp-summary] tr:has-text('合計') td").allInnerTexts();
  check(total.join(",") === "合計,3,1,1,1,1", `summary totals (${total.join(",")})`);
  await admin.screenshot({ path: `${shots}/rsvp-admin-summary.png`, fullPage: true });
  const csv = await admin.evaluate(async (id) => (await fetch(`/api/admin/events/${id}/rsvps.csv`)).text(), eventId);
  check(csv.includes("3年2組 15番,参加,1,") && csv.includes("1年1組 1番,不参加") && csv.includes("未回答"), "RSVP CSV lists answers by child number only");

  // ---- 締切後は変更できない
  await admin.click("tr:has-text('PTA説明会') button:has-text('編集')");
  await admin.fill("input[name=rsvpDeadline]", jst(-1));
  await admin.click("button:has-text('保存')");
  await admin.waitForSelector("td:has-text('PTA説明会')");
  await c.goto(`${BASE}/`);
  await c.waitForSelector("[data-testid=rsvp]");
  check((await c.innerText("[data-testid=rsvp]")).includes("締切を過ぎたため変更できません"), "after the deadline the app shows it is closed");
  check(!(await c.isVisible("text=事前申込が必要な行事があります")), "no reminder after the deadline");

  await browser.close();
  console.log("ALL RSVP E2E CHECKS PASSED");
})().catch((e) => {
  console.error(e);
  process.exit(1);
});
