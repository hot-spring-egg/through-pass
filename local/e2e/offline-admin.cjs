// 校務用パソコンに保存した管理画面（dist/admin-offline.html）を file:// で開き、通信なしで
// 学校の鍵の作成 → カードの作成 → 行事設定の作成 ができることを確かめる。
// 先に `VITE_APP_URL=https://example.github.io/through-pass/ npm run build` を実行しておく。
const { chromium } = require("playwright");
const fs = require("fs");
const path = require("path");
const jsQR = require("jsqr");

const ROOT = path.resolve(__dirname, "..");
const FILE = path.join(ROOT, "dist", "admin-offline.html");
const S = process.env.E2E_DIR || "/tmp/through-pass-offline-admin-e2e";
const PASSWORD = "offline-school-password";
fs.rmSync(S, { recursive: true, force: true });
fs.mkdirSync(S, { recursive: true });

const log = (...a) => console.log("•", ...a);
function check(cond, msg) {
  if (!cond) throw new Error("CHECK FAILED: " + msg);
  log("OK", msg);
}

async function readSvgQr(page, selector) {
  const img = await page.evaluate(async (sel) => {
    const svg = document.querySelector(sel).outerHTML;
    const url = URL.createObjectURL(new Blob([svg], { type: "image/svg+xml" }));
    const im = new Image();
    await new Promise((ok) => {
      im.onload = ok;
      im.src = url;
    });
    const c = document.createElement("canvas");
    c.width = c.height = 600;
    const ctx = c.getContext("2d");
    ctx.fillStyle = "#fff";
    ctx.fillRect(0, 0, 600, 600);
    ctx.drawImage(im, 0, 0, 600, 600);
    return Array.from(ctx.getImageData(0, 0, 600, 600).data);
  }, selector);
  return jsQR(new Uint8ClampedArray(img), 600, 600)?.data ?? null;
}

(async () => {
  // ほかのテストが dist を作り直していて、ファイル版がないときは作る
  if (!fs.existsSync(FILE)) require("child_process").execSync("npm run build", { cwd: path.resolve(__dirname, ".."), stdio: "ignore", env: { ...process.env, VITE_APP_URL: process.env.VITE_APP_URL || "https://example.github.io/through-pass/" } });
  check(fs.existsSync(FILE), "dist/admin-offline.html exists");
  const html = fs.readFileSync(FILE, "utf8");
  check(!/<(script|link)[^>]+(src|href)=/.test(html), "the file loads no other files");

  // 永続プロフィール（同じファイルを開き直しても、鍵がブラウザに残ることを確かめる）
  const ctx = await chromium.launchPersistentContext(`${S}/profile`, { viewport: { width: 1200, height: 900 }, acceptDownloads: true, offline: true });
  const requests = [];
  ctx.on("request", (r) => {
    if (!/^(file|data|blob):/.test(r.url())) requests.push(r.url());
  });
  try {
    let admin = ctx.pages()[0] ?? (await ctx.newPage());
    await admin.goto("file://" + FILE);
    await admin.waitForSelector("text=学校の鍵を作る（最初に1回だけ）");
    check(await admin.evaluate(() => window.isSecureContext && !!crypto.subtle), "file:// is a secure context with WebCrypto");
    check(!(await admin.isVisible("[data-testid=offline-download]")), "no download link inside the saved file");
    await admin.fill("input[name=newPassword]", PASSWORD);
    await admin.fill("input[name=newPassword2]", PASSWORD);
    const [dl] = await Promise.all([admin.waitForEvent("download"), admin.click("button:has-text('学校の鍵を作る')")]);
    await dl.saveAs(`${S}/key.json`);
    const key = JSON.parse(fs.readFileSync(`${S}/key.json`, "utf8"));
    check(key.type === "through-pass-school-key" && key.school === "", "key file is saved from the offline page");
    await admin.waitForFunction(() => document.querySelector("[data-testid=key-fingerprint]")?.textContent?.length === 9);
    const fp = await admin.innerText("[data-testid=key-fingerprint]");

    // 開き直すと鍵が残っている（パスワードで開く）
    await admin.close();
    admin = await ctx.newPage();
    await admin.goto("file://" + FILE);
    await admin.fill("input[name=password]", PASSWORD);
    await admin.click("button:has-text('鍵を開く')");
    await admin.waitForSelector("text=開いています");
    await admin.waitForFunction(() => document.querySelector("[data-testid=key-fingerprint]")?.textContent?.length === 9);
    check((await admin.innerText("[data-testid=key-fingerprint]")) === fp, "key stays in this PC's browser after reopening");

    // カード：アプリのアドレスは公開先（ビルドで入れた初期値）
    await admin.click(".tabs >> text=登録カード");
    await admin.waitForSelector("[data-testid=app-url]");
    const appUrl = await admin.inputValue("input[name=appUrl]");
    check(/^https:\/\/.+\/$/.test(appUrl), `app address is filled (${appUrl})`);
    await admin.selectOption("select[name=oneGrade]", "1");
    await admin.click("button:has-text('カードを作る')");
    await admin.waitForSelector("[data-testid=card-sheet]");
    const url = await readSvgQr(admin, "[data-testid=slip][data-slot='1'] .reg-qr svg");
    check(url && url.startsWith(`${appUrl}#k=`), "card QR points to the published app, not to the local file");
    await admin.click("text=閉じる");

    // アドレスが空ならカードを作れない
    await admin.fill("input[name=appUrl]", "");
    await admin.press("input[name=appUrl]", "Tab");
    await admin.fill("input[name=appUrl]", "http://bad");
    await admin.press("input[name=appUrl]", "Tab");
    check(await admin.isDisabled("button:has-text('カードを作る')"), "cards cannot be made without a valid https address");
    await admin.fill("input[name=appUrl]", appUrl);
    await admin.press("input[name=appUrl]", "Tab");

    // 行事設定
    await admin.click(".tabs >> text=行事");
    await admin.click("text=行事を作る");
    await admin.fill("input[name=name]", "運動会");
    await admin.click("text=保存する");
    await admin.waitForSelector("[data-testid=event-token]");
    check((await admin.inputValue("textarea[name=eventToken]")).startsWith(`TLE1.${key.publicKey}.`), "event setting is signed offline");
    check((await admin.innerText("[data-testid=admin-fingerprint]")) === fp, "check number shown for reception");
    await admin.screenshot({ path: `${S}/offline-admin.png` });

    // 説明書：管理画面の中で読めて、A4のPDFに印刷できる（学校名は入らない）
    await admin.click(".tabs >> text=説明書");
    await admin.waitForSelector("[data-testid=manual] .hero");
    const manualText = await admin.innerText("[data-testid=manual]");
    check(manualText.includes("個人情報の扱い") && manualText.includes("使い方の手順") && manualText.includes("困ったとき"), "manual is shown in the admin screen");
    check((await admin.locator("[data-testid=print-manual]").count()) === 1, "manual has a print / PDF button");
    await admin.emulateMedia({ media: "print" });
    const hidden = await admin.evaluate(() => ["header.bar", ".tabs", "[data-testid=print-manual]"].every((q) => document.querySelector(q).getClientRects().length === 0));
    check(hidden, "only the manual is printed (header, tabs and button are hidden)");
    const pdf = await admin.pdf({ preferCSSPageSize: true, printBackground: true });
    await admin.emulateMedia({ media: "screen" });
    const pdfPages = (pdf.toString("latin1").match(/\/Type\s*\/Page[^s]/g) || []).length;
    check(pdfPages >= 8 && pdfPages <= 20, `manual prints as A4 pages (${pdfPages})`);

    // 保護者向けの案内：A4 2ページ（両面1枚）で配れる
    await admin.click("[data-testid=manual-parent]");
    await admin.waitForSelector("[data-testid=manual] .parent");
    check((await admin.innerText("[data-testid=manual]")).includes("個人情報は入力しません"), "parent guide is shown");
    const imgs = await admin.$$eval("[data-testid=manual] img", (els) => els.map((e) => e.complete && e.naturalWidth > 0));
    check(imgs.length === 3 && imgs.every(Boolean), "parent guide shows the app screenshots (inside the offline file)");
    await admin.emulateMedia({ media: "print" });
    const ppdf = await admin.pdf({ preferCSSPageSize: true, printBackground: true });
    await admin.emulateMedia({ media: "screen" });
    const ppages = (ppdf.toString("latin1").match(/\/Type\s*\/Page[^s]/g) || []).length;
    check(ppages === 2, `parent guide prints on one sheet, both sides (${ppages} pages)`);

    check(requests.length === 0, `no network requests (${requests.join(", ")})`);
    console.log("ALL OFFLINE ADMIN CHECKS PASSED");
  } finally {
    await ctx.close();
  }
})().catch((e) => {
  console.error(e);
  process.exit(1);
});
