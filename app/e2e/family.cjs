// 通しテスト：保護者の自己手続き（兄弟姉妹の結びつけ・家族の追加・機種変更・枠の解除）と、学校による結びつけ解除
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
async function authenticator(page) {
  const cdp = await page.context().newCDPSession(page);
  await cdp.send("WebAuthn.enable");
  await cdp.send("WebAuthn.addVirtualAuthenticator", {
    options: { protocol: "ctap2", transport: "internal", hasResidentKey: true, hasUserVerification: true, isUserVerified: true, automaticPresenceSimulation: true },
  });
}
async function phone(browser) {
  const ctx = await browser.newContext({ ...devices["Pixel 7"] });
  const page = await ctx.newPage();
  page.on("dialog", (d) => d.accept());
  return page;
}
async function join(page, code) {
  await page.goto(`${BASE}/join#${code}`);
  await page.click("button:has-text('このスマホを登録する')");
  await page.waitForSelector("text=登録が完了しました");
}
async function familyTab(page) {
  await page.goto(`${BASE}/`);
  await page.click(".tabs button:has-text('家族')");
  await page.waitForSelector("text=兄弟姉妹を追加する");
}

(async () => {
  const browser = await chromium.launch();

  // 準備：初期設定と取込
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

  // 3年2組15番の保護者（上の子）と、1年1組1番のカードで先に登録した祖母
  const parent = await phone(browser);
  await join(parent, codes["3年2組15"][0]);
  const grandma = await phone(browser);
  await join(grandma, codes["1年1組1"][1]);

  // ---- 兄弟姉妹の結びつけ
  await familyTab(parent);
  await parent.click("button:has-text('兄弟姉妹を追加する')");
  await parent.fill("input[placeholder='XXXX-XXXX-XXXX']", codes["1年1組1"][0]);
  await parent.click("button:has-text('確認')");
  await parent.waitForSelector("text=同じ家族にします");
  const prev = await parent.innerText("main");
  check(prev.includes("3年2組 15番") && prev.includes("1年1組 1番") && prev.includes("（1台）"), "link preview shows both children and the moving device");
  await parent.screenshot({ path: `${shots}/family-link-preview.png` });
  await parent.click("button:has-text('同じ家族にする')");
  await parent.waitForSelector("text=同じ家族にしました");
  check((await parent.innerText(".notice.ok")).includes("3年2組 15番、1年1組 1番"), "siblings linked");

  // 祖母のスマホも同じ家族になっている
  await grandma.goto(`${BASE}/`);
  await grandma.waitForSelector("text=家族 2");
  check((await grandma.innerText("main")).includes("3年2組 15番、1年1組 1番"), "grandma's device moved into the linked family as slot 2");

  // 下の子の残りのカードは使えない
  const other = await phone(browser);
  await other.goto(`${BASE}/join#${codes["1年1組1"][2]}`);
  await other.click("button:has-text('このスマホを登録する')");
  await other.waitForSelector(".notice.ng");
  check((await other.innerText(".notice.ng")).includes("有効期限が切れています"), "younger child's unused cards are invalidated");

  // ---- 家族の追加（招待QR）
  await familyTab(parent);
  await parent.click("button:has-text('家族を追加する')");
  const inviteUrl = await parent.locator("[data-testid=family-qr]").getAttribute("data-url");
  await parent.screenshot({ path: `${shots}/family-invite.png` });
  const aunt = await phone(browser);
  await aunt.goto(inviteUrl);
  await aunt.click("button:has-text('このスマホを登録する')");
  await aunt.waitForSelector("text=登録が完了しました");
  check((await aunt.innerText("main")).includes("家族 3"), "invited family member registered as slot 3");
  const reuse = await phone(browser);
  await reuse.goto(inviteUrl);
  await reuse.click("button:has-text('このスマホを登録する')");
  await reuse.waitForSelector(".notice.ng");
  check((await reuse.innerText(".notice.ng")).includes("この招待は使えません"), "invite QR works only once");

  // ---- 機種変更
  await familyTab(parent);
  await parent.click("button:has-text('機種変更')");
  const transferUrl = await parent.locator("[data-testid=family-qr]").getAttribute("data-url");
  const newPhone = await phone(browser);
  await newPhone.goto(transferUrl);
  await newPhone.click("button:has-text('このスマホに引き継ぐ')");
  await newPhone.waitForSelector("[data-testid=transfer-waiting]");
  await parent.waitForSelector("button:has-text('承認する')", { timeout: 10000 });
  await parent.screenshot({ path: `${shots}/family-transfer-approve.png` });
  await parent.click("button:has-text('承認する')");
  await parent.waitForSelector("text=引き継ぎが完了しました");
  await newPhone.waitForSelector("text=引き継ぎが完了しました", { timeout: 10000 });
  check((await newPhone.innerText("main")).includes("家族 1"), "new phone took over slot 1");
  await parent.goto(`${BASE}/`);
  await parent.waitForSelector("text=このスマホはまだ登録されていません");
  log("OK old phone no longer holds the pass");
  await familyTab(newPhone);
  check(await newPhone.locator("button:has-text('機種変更')").isDisabled(), "second transfer within 30 days is blocked");

  // ---- 枠の解除
  await newPhone.locator("tr:has-text('家族 3') button:has-text('解除')").click();
  await newPhone.waitForSelector("tr:has-text('家族 3') .pill:has-text('空き')");
  await aunt.goto(`${BASE}/`);
  await aunt.waitForSelector(".notice.ng");
  check((await aunt.innerText(".notice.ng")).includes("登録されていません"), "released slot's device can no longer use the pass");
  await newPhone.screenshot({ path: `${shots}/family-slots.png`, fullPage: true });

  // ---- 学校による結びつけ解除
  await admin.click(".tabs >> text=家族枠");
  await admin.selectOption("main select", { label: "3年2組（1人）" });
  await admin.waitForSelector("text=1年1組 1番 の結びつけを解除");
  await admin.screenshot({ path: `${shots}/admin-families-links.png`, fullPage: true });
  await admin.click("text=1年1組 1番 の結びつけを解除");
  await admin.waitForSelector("text=1年1組 1番 の結びつけを解除", { state: "detached" });
  await newPhone.goto(`${BASE}/`);
  await newPhone.waitForSelector("text=家族 1");
  const after = await newPhone.innerText("main");
  check(after.includes("3年2組 15番") && !after.includes("1年1組 1番"), "school unlinked the siblings");
  await admin.click(".tabs >> text=操作ログ");
  await admin.waitForSelector("td:has-text('兄弟姉妹の結びつけ解除')");
  check((await admin.innerText("table")).includes("保護者：兄弟姉妹の結びつけ"), "parent actions appear in the audit log");

  await browser.close();
  console.log("ALL FAMILY E2E CHECKS PASSED");
})().catch((e) => {
  console.error(e);
  process.exit(1);
});
