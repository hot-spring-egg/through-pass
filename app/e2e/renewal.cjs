// 通しテスト：年度更新（前年度 → 今年度。反映日を過ぎているので確定と同時に反映）→ 年度初めの手続き → 完了状況・未完了一覧
// → 来年度への年度更新の確定と取り消し
// 準備：E2E_YEAR=<前年度> E2E_EXPIRES=<今年度+1>-04-30 ./e2e/prepare.sh（app/README.md の「通しテスト」を参照）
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
const jstDate = (offsetDays = 0) => new Date(Date.now() + 9 * 3600e3 + offsetDays * 86400e3).toISOString().slice(0, 10);
const today = jstDate();
const Y = Number(today.slice(5, 7)) >= 4 ? Number(today.slice(0, 4)) : Number(today.slice(0, 4)) - 1; // 今年度
const clamp = (d) => (d < `${Y}-04-01` ? `${Y}-04-01` : d > `${Y + 1}-03-31` ? `${Y + 1}-03-31` : d);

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
  return page;
}
async function tryJoin(browser, code) {
  const page = await (await browser.newContext({ ...devices["Pixel 7"] })).newPage();
  await page.goto(`${BASE}/join#${code}`);
  await page.click("button:has-text('このスマホを登録する')");
  await page.waitForSelector(".notice.ng");
  return page.innerText(".notice.ng");
}
function csvFile(name, lines) {
  const f = `${S}/${name}`;
  fs.writeFileSync(f, ["旧年,旧組,旧番号,新年,新組,新番号", ...lines].join("\n"));
  return f;
}

(async () => {
  const browser = await chromium.launch();
  const admin = await (await browser.newContext({ viewport: { width: 1200, height: 1000 } })).newPage();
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
  log(`OK imported ${Y - 1} data`);

  // 前年度に登録した3家族
  const a = await phone(browser, codes["3年2組15"][0]); // 進級して 4年1組8番
  const b = await phone(browser, codes["1年1組1"][0]); // 転出
  const c = await phone(browser, codes["5年2組3"][0]); // 5年2組3番（6年へ）と 1年1組2番（2年へ）の兄弟

  // ---- 年度更新：誤りのあるCSV
  await admin.click(".tabs >> text=年度更新");
  await admin.fill("input[type=number]", String(Y));
  await admin.waitForSelector(`text=${Y - 1}年度の児童 4人`);
  await admin.setInputFiles("input[type=file]", csvFile("bad.csv", ["3,2,15,4,1,8", "3,2,15,4,1,9", "2,2,2,3,1,1"]));
  await admin.click("button:has-text('確認する')");
  await admin.waitForSelector("[data-testid=renewal-preview]");
  const bad = await admin.innerText("[data-testid=renewal-preview]");
  check(bad.includes("3行目：旧の 3年2組15番 が 2行目にもあります") && bad.includes("4行目：旧の名簿に 2年2組2番 がいません"), "errors are listed with line numbers");
  check(!(await admin.isVisible("button:has-text('確定する')")), "cannot apply while there are errors");

  // ---- 正しいCSV（1年1組1番は転出、新1年生が1人）
  await admin.setInputFiles("input[type=file]", csvFile("good.csv", ["3,2,15,4,1,8", "5,2,3,6,2,3", "1,1,2,2,1,5", ",,,1,1,1"]));
  await admin.click("button:has-text('確認する')");
  await admin.waitForSelector("text=継続 3人 / 新規 1人 / 卒業・転出 1人 / 終了する家族 1");
  check((await admin.innerText("[data-testid=renewal-preview]")).includes("6年生以外で、新の名簿にいない児童が 1人います"), "transfer-out warning shown");
  await admin.fill("input[name=opening]", clamp(jstDate(-13)));
  await admin.fill("input[name=entrance]", clamp(jstDate(6)));
  await admin.fill("input[name=deadline]", `${Y + 1}-03-31`);
  await admin.screenshot({ path: `${shots}/renewal-preview.png`, fullPage: true });
  await admin.click("button:has-text('確定する')");
  await admin.waitForSelector("[data-testid=renewal-status]");
  check((await admin.innerText("[data-testid=renewal-status]")).includes("反映済み"), "renewal applied and, past April 1, finalized at once");
  await admin.screenshot({ path: `${shots}/renewal-done.png`, fullPage: true });

  // 終了した家族のスマホは使えない。前年度の未使用のコードは失効
  await b.goto(`${BASE}/`);
  await b.waitForSelector(".notice.ng");
  check((await b.innerText(".notice.ng")).includes("無効"), "the family that left can no longer use the pass");
  check((await tryJoin(browser, codes["3年2組15"][1])).includes("有効期限が切れています"), "last year's unused codes are expired");

  // ---- 年度初めの手続き：A は入学式の前なので「入学式の後に追加する」を選べる
  await a.goto(`${BASE}/`);
  await a.waitForSelector("[data-testid=procedure-banner]");
  check((await a.innerText("main")).includes("4年1組 8番"), "continuing family sees the new number");
  await a.screenshot({ path: `${shots}/procedure-banner.png`, fullPage: true });
  await a.click("button:has-text('手続きをする')");
  await a.click("button:has-text('合っています')");
  await a.click("button:has-text('入学式の後に追加する')");
  await a.waitForSelector("[data-testid=procedure-finished]");
  check((await a.innerText("[data-testid=procedure-finished]")).includes("もう一度お知らせします"), "family A deferred until after the entrance ceremony");
  await a.click("button:has-text('来校パスにもどる')");
  check(await a.isVisible("[data-testid=procedure-banner]"), "deferred procedure is still shown as unfinished");

  // C は最後まで進める
  await c.goto(`${BASE}/`);
  await c.click("button:has-text('手続きをする')");
  check((await c.innerText("[data-testid=procedure]")).includes("6年2組 3番"), "step 1 shows this year's numbers");
  await c.click("button:has-text('合っています')");
  await c.click("button:has-text('いいえ')");
  await c.waitForSelector("text=家族枠の確認");
  await c.screenshot({ path: `${shots}/procedure-step3.png`, fullPage: true });
  await c.click("button:has-text('次へ')");
  await c.click("button:has-text('確認しました')");
  await c.waitForSelector("text=年度初めの手続きが終わりました");
  await c.click("button:has-text('来校パスにもどる')");
  check(!(await c.isVisible("[data-testid=procedure-banner]")), "family C finished the procedure");

  // ---- 学校側の完了状況
  await admin.click(".tabs >> text=年度初めの手続き");
  await admin.waitForSelector("[data-testid=procedure-stats]");
  const stats = await admin.innerText("[data-testid=procedure-stats]");
  check(stats.includes("完了状況：1 / 3家族"), "overall: 1 of 3 families done");
  const row = async (label) => (await admin.locator(`[data-testid=procedure-stats] tr:has(td:text-is('${label}')) td`).allInnerTexts()).slice(0, 6).join(",");
  check((await row("6年2組")) === "6年2組,1/1家族,100%,0,0,0" && (await row("2年1組")) === "2年1組,1/1家族,100%,0,0,0", "siblings count as done in both classes");
  check((await row("4年1組")) === "4年1組,0/1家族,0%,0,0,1", "family A is listed as 'after the entrance ceremony'");
  check((await row("1年1組")) === "1年1組,0/1家族,0%,1,0,0", "the new first grader's family is unregistered");
  await admin.screenshot({ path: `${shots}/procedure-admin.png`, fullPage: true });
  await admin.locator("tr:has(td:text-is('4年1組')) button:has-text('未完了の一覧を印刷')").click();
  await admin.waitForSelector(".print-sheet", { state: "attached" });
  await admin.emulateMedia({ media: "print" });
  const sheet = await admin.innerText(".print-sheet");
  check(sheet.includes("4年1組 8番") && sheet.includes("入学式の後に追加予定"), "printable list of unfinished families (numbers only)");
  await admin.screenshot({ path: `${shots}/procedure-print.png`, fullPage: true });
  await admin.emulateMedia({ media: "screen" });

  // ---- 登録カードの発行（新1年生の家族）。コードはブラウザで作り、サーバーにはハッシュだけを送る
  await admin.click(".tabs >> text=カード発行");
  await admin.waitForSelector("[data-testid=card-candidates]");
  const cand = await admin.innerText("[data-testid=card-candidates]");
  check(cand.includes("1年1組") && !cand.includes("4年1組") && !cand.includes("6年2組"), "only families without a registered phone or valid code need cards");
  check((await admin.inputValue("input[name=expires]")) === `${Y + 1}-03-31`, "card expiry defaults to the procedure deadline");
  await admin.click("button:has-text('発行して印刷する')");
  await admin.waitForSelector("[data-testid=card-print]");
  const newCodes = await admin.locator("[data-testid=reg-code]").allInnerTexts();
  check(newCodes.length === 6 && new Set(newCodes).size === 6 && newCodes.every((x) => /^[2-9A-Z]{4}-[2-9A-Z]{4}-[2-9A-Z]{4}$/.test(x)), "6 cards generated in the browser");
  check((await admin.innerText("[data-testid=card-print]")).includes("1年1組 1番"), "cards show the child's number only");
  await admin.screenshot({ path: `${shots}/cards-print.png`, fullPage: true });
  await admin.emulateMedia({ media: "print" });
  await admin.pdf({ path: `${shots}/cards.pdf`, format: "A4", preferCSSPageSize: true }); // 印刷したときの見た目
  await admin.emulateMedia({ media: "screen" });
  await admin.click("button:has-text('閉じる')");
  await admin.waitForSelector("text=カードが必要な家族はありません");
  log("OK no more families need cards");
  const first = await phone(browser, newCodes[0]);
  await first.goto(`${BASE}/`);
  await first.waitForSelector("text=1年1組 1番");
  log("OK a parent registered with a browser-issued card");

  // 再発行（家族枠の画面から）：前のカードは使えなくなる
  await admin.click(".tabs >> text=家族枠");
  await admin.selectOption("main select", { label: "1年1組（1人）" });
  await admin.click("tr:has-text('1番') button:has-text('再発行')");
  await admin.waitForSelector("[data-testid=card-print]");
  const reCodes = await admin.locator("[data-testid=reg-code]").allInnerTexts();
  check(reCodes.length === 5 && !reCodes.includes(newCodes[1]), "reissue makes new codes for the 5 unregistered slots");
  await admin.click("button:has-text('閉じる')");
  check((await tryJoin(browser, newCodes[1])).includes("有効期限が切れています"), "the previous unused card no longer works");
  await phone(browser, reCodes[0]);
  log("OK the reissued card works");

  // ---- 来年度への年度更新：反映日（4月1日）より前なので取り消せる
  await admin.click(".tabs >> text=年度更新");
  await admin.fill("input[type=number]", String(Y + 1));
  await admin.waitForSelector(`text=${Y}年度の児童 4人`);
  await admin.setInputFiles("input[type=file]", csvFile("next.csv", ["4,1,8,5,1,8", "2,1,5,3,1,5", "1,1,1,2,1,1", ",,,1,1,1"]));
  await admin.click("button:has-text('確認する')");
  await admin.waitForSelector("text=継続 3人 / 新規 1人 / 卒業・転出 1人");
  await admin.click("button:has-text('確定する')");
  await admin.waitForSelector("[data-testid=renewal-status]");
  check((await admin.innerText("[data-testid=renewal-status]")).includes(`確定済み（4月1日（`), "next year's renewal waits for April 1");
  await admin.click("button:has-text('確定を取り消す')");
  await admin.waitForSelector("text=取り消しました");
  await admin.waitForSelector("text=① 進級名簿CSVを選ぶ");
  log("OK renewal undone before April 1");
  await a.goto(`${BASE}/`);
  await a.waitForSelector("text=4年1組 8番");
  log("OK current year is unaffected");

  await admin.click(".tabs >> text=操作ログ");
  await admin.waitForSelector("td:has-text('年度更新の取り消し')");
  const audit = await admin.innerText("table");
  check(
    audit.includes("年度更新の確定") && audit.includes("年度更新の取り消し") && audit.includes("未完了一覧の印刷") && audit.includes("登録カードの再発行"),
    "audit log shows renewal and card actions",
  );
  check(![...newCodes, ...reCodes].some((x) => audit.includes(x) || audit.includes(x.replace(/-/g, ""))), "codes are not written to the audit log");

  await browser.close();
  console.log("ALL RENEWAL E2E CHECKS PASSED");
})().catch((e) => {
  console.error(e);
  process.exit(1);
});
