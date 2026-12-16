// 通しテスト：初年度を管理画面だけで始める（名簿CSV → 家族の作成 → ブラウザでカード発行 → 保護者の登録）
// データベースを初期化してから実行する（app/README.md の「通しテスト」を参照）。tools/issue_cards は使わない
const { chromium, devices } = require("playwright");
const fs = require("fs");
const S = process.env.E2E_DIR || "/tmp/through-pass-e2e";
const BASE = process.env.BASE_URL || "http://localhost:8787";
fs.mkdirSync(`${S}/shots`, { recursive: true });

const log = (...a) => console.log("•", ...a);
function check(cond, msg) {
  if (!cond) throw new Error("CHECK FAILED: " + msg);
  log("OK", msg);
}
const today = new Date(Date.now() + 9 * 3600e3).toISOString().slice(0, 10);
const Y = Number(today.slice(5, 7)) >= 4 ? Number(today.slice(0, 4)) : Number(today.slice(0, 4)) - 1;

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

  // 名簿（氏名なし）
  const roster = `${S}/roster-admin.csv`;
  fs.writeFileSync(roster, "年,組,番号,兄弟グループ\n1,1,1,\n1,1,2,G1\n5,2,3,G1\n3,2,15,\n3,2,15,\n");
  await admin.click(".tabs >> text=取込");
  await admin.setInputFiles("input[name=roster]", roster);
  await admin.click("button:has-text('確認する')");
  await admin.waitForSelector(".notice.ng");
  check((await admin.innerText(".notice.ng")).includes("6行目：3年2組15番 が 5行目と重複しています"), "roster errors are shown with line numbers");
  const fixed = `${S}/roster-admin-fixed.csv`;
  fs.writeFileSync(fixed, "年,組,番号,兄弟グループ\n1,1,1,\n1,1,2,G1\n5,2,3,G1\n3,2,15,\n");
  await admin.setInputFiles("input[name=roster]", fixed);
  await admin.click("button:has-text('確認する')");
  await admin.waitForSelector("text=児童 4人・家族 3（各6枠）を作ります");
  await admin.click("button:has-text('登録する')");
  await admin.waitForSelector("text=続けて「カード発行」で");
  log("OK families created from the roster");

  // カード発行（全学級）
  await admin.click(".tabs >> text=カード発行");
  await admin.waitForSelector("[data-testid=card-candidates]");
  const cand = await admin.innerText("[data-testid=card-candidates]");
  check(cand.includes("1年1組") && cand.includes("3年2組") && cand.includes("5年2組") && !cand.includes("1年1組\t2"), "cards are grouped by the eldest child's class");
  await admin.fill("input[name=expires]", `${Y + 1}-04-30`);
  await admin.click("button:has-text('発行して印刷する')");
  await admin.waitForSelector("[data-testid=card-print]");
  const codes = await admin.locator("[data-testid=reg-code]").allInnerTexts();
  check(codes.length === 18, "18 cards (3 families x 6)");
  const text = await admin.innerText("[data-testid=card-print]");
  check(text.includes("5年2組 3番") && text.includes("兄弟姉妹：1年1組 2番"), "sibling family's cards go to the eldest child and list the sibling");
  await admin.screenshot({ path: `${S}/shots/cards-admin-print.png` });
  // カードの並びは学級順：1年1組（1番）→ 3年2組 → 5年2組
  const sibCode = codes[12];
  await admin.click("button:has-text('閉じる')");

  const parent = await (await browser.newContext({ ...devices["Pixel 7"] })).newPage();
  await parent.goto(`${BASE}/join#${sibCode}`);
  await parent.click("button:has-text('このスマホを登録する')");
  await parent.waitForSelector("text=登録が完了しました");
  await parent.goto(`${BASE}/`);
  await parent.waitForSelector("text=5年2組 3番、1年1組 2番");
  log("OK parent registered with a card issued in the browser");

  await admin.click(".tabs >> text=操作ログ");
  await admin.waitForSelector("td:has-text('登録カードの発行')");
  const audit = await admin.innerText("table");
  check(audit.includes("名簿の登録（初年度）") && !codes.some((x) => audit.includes(x)), "audit log records the issue without the codes");

  await browser.close();
  console.log("ALL CARDS E2E CHECKS PASSED");
})().catch((e) => {
  console.error(e);
  process.exit(1);
});
