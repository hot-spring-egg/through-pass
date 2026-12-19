// 通しテスト（サーバーなし版）：学校の鍵 → カード印刷 → 保護者の登録 → 受付で読み取り（偽のカメラ）→ 記録の取り込み
// 使い方は local/README.md の「テスト」を参照
const { chromium, devices } = require("playwright");
const { execSync, spawn } = require("child_process");
const fs = require("fs");
const path = require("path");
const jsQR = require("jsqr");

const ROOT = path.resolve(__dirname, "..");
const S = process.env.E2E_DIR || "/tmp/through-pass-local-e2e";
const PORT = 4173;
const BASE = `http://localhost:${PORT}/`;
const PASSWORD = "e2e-school-password";
fs.rmSync(S, { recursive: true, force: true });
fs.mkdirSync(`${S}/shots`, { recursive: true });

const log = (...a) => console.log("•", ...a);
function check(cond, msg) {
  if (!cond) throw new Error("CHECK FAILED: " + msg);
  log("OK", msg);
}
function jstHHMM(offsetMin) {
  return new Date(Date.now() + 9 * 3600e3 + offsetMin * 60e3).toISOString().slice(11, 16);
}
const today = new Date(Date.now() + 9 * 3600e3).toISOString().slice(0, 10);

let server = null;
async function startServer() {
  if (server) server.kill();
  execSync("npx vite build", { cwd: ROOT, stdio: "pipe" });
  server = spawn("npx", ["vite", "preview", "--port", String(PORT), "--strictPort"], { cwd: ROOT, stdio: "ignore", detached: true });
  for (let i = 0; i < 50; i++) {
    try {
      const r = await fetch(BASE);
      if (r.ok) return;
    } catch {}
    await new Promise((r) => setTimeout(r, 200));
  }
  throw new Error("preview server did not start");
}
function stopServer() {
  if (server) {
    try {
      process.kill(-server.pid);
    } catch {}
    server = null;
  }
}

/** 画面のQR（SVG）を画像にして読み取る */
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

/** 要素の画像から、偽のカメラ用の動画を作る */
async function toY4m(locator, name) {
  const png = `${S}/${name}.png`;
  await locator.screenshot({ path: png });
  execSync(`ffmpeg -loglevel error -y -loop 1 -i ${png} -vf "scale=480:480,pad=640:480:80:0:white,format=yuv420p" -t 6 -r 10 ${S}/${name}.y4m`);
  return `${S}/${name}.y4m`;
}

/** 受付の端末（同じプロフィールを使い続けるので、記録が端末に残る） */
async function reception(y4m, fn) {
  const ctx = await chromium.launchPersistentContext(`${S}/reception-profile`, {
    args: ["--use-fake-device-for-media-stream", "--use-fake-ui-for-media-stream", ...(y4m ? [`--use-file-for-fake-video-capture=${y4m}`] : [])],
    permissions: ["camera"],
    viewport: { width: 1366, height: 633 }, // GIGA の Chromebook（1366×768）でブラウザを開いたときの大きさ
    acceptDownloads: true,
  });
  const page = ctx.pages()[0] ?? (await ctx.newPage());
  try {
    await page.goto(`${BASE}scan.html`);
    const out = await fn(page);
    const [sh, ih] = await page.evaluate(() => [document.documentElement.scrollHeight, innerHeight]);
    check(sh <= ih, `reception fits a Chromebook screen without scrolling (${sh}/${ih})`);
    return out;
  } finally {
    await ctx.close();
  }
}

async function scanResult(page, name) {
  const res = page.locator("[data-testid=scan-result]");
  await res.waitFor({ timeout: 20000 });
  await page.waitForTimeout(300);
  const text = await res.innerText();
  await page.screenshot({ path: `${S}/shots/scan-${name}.png` });
  return text;
}

(async () => {
  const browser = await chromium.launch();
  try {
    // ---- 1. 学校の鍵を作る（学校名・公開鍵はアプリのコードに入れない）
    await startServer();
    let ctx = await browser.newContext({ viewport: { width: 1200, height: 900 }, acceptDownloads: true });
    let admin = await ctx.newPage();
    await admin.goto(`${BASE}admin.html`);
    await admin.fill("input[name=newPassword]", PASSWORD);
    await admin.fill("input[name=newPassword2]", PASSWORD + "x");
    await admin.click("button:has-text('学校の鍵を作る')");
    await admin.waitForSelector("text=確認のパスワードが違います");
    check(true, "password confirmation is checked");
    await admin.fill("input[name=newPassword2]", PASSWORD);
    const [dl] = await Promise.all([admin.waitForEvent("download"), admin.click("button:has-text('学校の鍵を作る')")]);
    const keyPath = `${S}/school-key.json`;
    await dl.saveAs(keyPath);
    const keyFile = JSON.parse(fs.readFileSync(keyPath, "utf8"));
    check(keyFile.type === "through-pass-school-key" && !JSON.stringify(keyFile).includes('"d"'), "key file is downloaded and the private key is encrypted");
    await admin.waitForSelector("text=鍵ファイル");
    const fingerprint = await admin.innerText("[data-testid=key-fingerprint]");
    check(/^[A-Z2-9]{4}-[A-Z2-9]{4}$/.test(fingerprint), `key check number is shown (${fingerprint})`);
    check(keyFile.school === "", "key file has no school name");
    await admin.screenshot({ path: `${S}/shots/admin-key-created.png`, fullPage: true });
    await ctx.close();

    // ---- 2. 別のパソコンで鍵ファイルを読み込む
    ctx = await browser.newContext({ viewport: { width: 1200, height: 900 }, acceptDownloads: true });
    admin = await ctx.newPage();
    await admin.goto(`${BASE}admin.html`);
    await admin.setInputFiles("input[name=keyFile]", keyPath);
    await admin.fill("input[name=password]", "wrong-password-x");
    await admin.click("button:has-text('鍵を開く')");
    await admin.waitForSelector("text=パスワードが違います");
    check(true, "wrong password is refused");
    await admin.fill("input[name=password]", PASSWORD);
    await admin.click("button:has-text('鍵を開く')");
    await admin.waitForSelector("text=開いています");
    check((await admin.innerText("[data-testid=key-fingerprint]")) === fingerprint, "same key check number on the other PC");

    // ---- 3. 登録カード：3年1組を3人にして印刷
    await admin.click(".tabs >> text=登録カード");
    await admin.waitForSelector("input[name=count-6-4]");
    check((await admin.locator("[data-testid=class-counts] input").count()) === 24, "6 grades x 4 classes are built in");
    check((await admin.inputValue("input[name=count-6-4]")) === "40", "default is the maximum of 40");
    await admin.fill("input[name=schoolName]", "テスト学校");
    await admin.press("input[name=schoolName]", "Tab");
    await admin.fill("input[name=count-3-1]", "3");
    await admin.press("input[name=count-3-1]", "Tab");
    await admin.selectOption("select[name=printGrade]", "3");
    await admin.selectOption("select[name=printClass]", "1");
    await admin.click("button:text-is('3人分のカードを作る')");
    await admin.waitForSelector("[data-testid=card-sheet]");
    check((await admin.locator("[data-testid=card-sheet]").count()) === 3, "3 pages (one per child)");
    check((await admin.locator("[data-testid=slip]").count()) === 18, "6 guardian cards per child");
    check((await admin.locator("[data-testid=slip]").first().innerText()).includes("テスト学校"), "school name (saved only on this PC) is printed on the cards");
    await admin.screenshot({ path: `${S}/shots/cards.png`, fullPage: false });
    const pdf = `${S}/cards.pdf`;
    await admin.pdf({ path: pdf, format: "A4", printBackground: true });
    const pages = (fs.readFileSync(pdf, "latin1").match(/\/Type\s*\/Page[^s]/g) || []).length;
    check(pages === 3, `printed as 3 A4 pages (${pages})`);
    const slip = (seat, slot) => `[data-testid=slip][data-seat='${seat}'][data-slot='${slot}'] .reg-qr svg`;
    const card11 = await readSvgQr(admin, slip("3年1組1番", 1));
    const card12 = await readSvgQr(admin, slip("3年1組1番", 2));
    const card21 = await readSvgQr(admin, slip("3年1組2番", 1));
    check(card11 && card11.startsWith(`${BASE}#k=`) && card12 !== card11, "printed QR is a URL with the card in the # part");
    await admin.click("text=閉じる");

    // ---- 4. 行事：今日の授業参観（3年は今の時間、1人の子につき1人まで）
    await admin.click(".tabs >> text=行事");
    await admin.click("text=行事を作る");
    await admin.fill("input[name=name]", "授業参観");
    await admin.fill("input[name=date]", today);
    await admin.selectOption("select[name=maxPerChild]", "1");
    await admin.fill("input[name=wLabel]", "3年");
    await admin.fill("input[name=wOpen]", jstHHMM(-30));
    await admin.fill("input[name=wExit]", jstHHMM(90));
    await admin.uncheck("input[name=tAll]");
    await admin.check("input[name=t3]");
    await admin.click("text=保存する");
    await admin.waitForSelector("[data-testid=event-token]");
    let token = await admin.inputValue("textarea[name=eventToken]");
    check(token.startsWith("TLE1.") && (await admin.locator("[data-testid=event-token] .qr svg").count()) === 1, "event setting for reception is signed and shown as QR");
    check((await admin.innerText("[data-testid=admin-fingerprint]")) === fingerprint, "event setting screen shows the key check number");
    await admin.screenshot({ path: `${S}/shots/event-token.png` });

    // ---- 5. 保護者：カードのQRを読み取る（カメラアプリから開いた想定）
    const parentCtx = await browser.newContext({ ...devices["Pixel 7"] });
    const parent = await parentCtx.newPage();
    await parent.goto(card11);
    await parent.waitForSelector("text=登録しました");
    check((await parent.innerText("[data-testid=notice]")).includes("3年1組1番 保護者1"), "parent 1 registered");
    check(!parent.url().includes("#"), "card content is removed from the address bar");
    check(
      /あと\d+秒で新しいQRに変わります/.test(await parent.innerText("[data-testid=countdown]")) && (await parent.locator(".run .run-kid").count()) === 1,
      "pass shows the seconds left and a child running to the school",
    );
    await parent.locator("[data-testid=pass-qr] svg").waitFor();
    await parent.screenshot({ path: `${S}/shots/parent1.png` });
    // QRをタッチすると、白い画面いっぱいにQRが大きく出て、もう一度タッチで戻る
    await parent.click("[data-testid=pass-qr]");
    await parent.locator(".bright-qr svg").waitFor();
    const bq = await parent.locator(".bright-qr").boundingBox();
    const vw = parent.viewportSize().width;
    check(
      bq.width > vw * 0.85 && (await parent.locator("[data-testid=bright] [data-testid=countdown]").count()) === 1 && (await parent.innerText("[data-testid=bright]")).includes("3年1組1番"),
      "tapping the QR shows it large on a white screen with the countdown",
    );
    await parent.screenshot({ path: `${S}/shots/parent1-bright.png` });
    await parent.click("[data-testid=bright]");
    await parent.locator("[data-testid=bright]").waitFor({ state: "detached" });
    check((await parent.locator(".bright").count()) === 0, "tapping again goes back to the normal screen");
    const p1video = await toY4m(parent.locator("[data-testid=pass-qr]"), "p1");

    const parent2Ctx = await browser.newContext({ ...devices["Pixel 7"] });
    const parent2 = await parent2Ctx.newPage();
    await parent2.goto(card12);
    await parent2.waitForSelector("text=登録しました");
    await parent2.locator("[data-testid=pass-qr] svg").waitFor();
    const p2video = await toY4m(parent2.locator("[data-testid=pass-qr]"), "p2");

    // 圏外でも開ける（Service Worker のキャッシュ）
    await parent.reload();
    await parent.waitForTimeout(1500);
    await parentCtx.setOffline(true);
    await parent.reload();
    await parent.locator("[data-testid=pass-qr] svg").waitFor({ timeout: 10000 });
    check(true, "parent app opens and shows the QR while offline");
    await parentCtx.setOffline(false);

    // ---- 6. 受付：行事設定を読み込み、保護者1のQRを読み取る
    let text = await reception(p1video, async (page) => {
      await page.click("text=文字列を貼り付ける");
      await page.fill("textarea[name=eventToken]", token);
      await page.click("button:has-text('読み込む')");
      await page.waitForSelector("[data-testid=trust-key]");
      check((await page.innerText("[data-testid=fingerprint]")) === fingerprint, "first event setting asks to register the school key with the same check number");
      await page.screenshot({ path: `${S}/shots/reception-trust.png` });
      await page.click("text=同じなので登録する");
      await page.waitForSelector("text=読み込みました");
      return scanResult(page, "p1-entry");
    });
    check(text.includes("入場を記録しました") && text.includes("3年1組1番") && text.includes("保護者1"), "parent 1 can enter (judged on the device)");

    // 偽の設定は読み込めない
    await reception(null, async (page) => {
      await page.click("[data-testid=load-more]");
      await page.click("text=文字列を貼り付ける");
      const parts = token.split(".");
      const body = Buffer.from(parts[2], "base64url").toString().replace("授業参観", "運動会");
      await page.fill("textarea[name=eventToken]", [parts[0], parts[1], Buffer.from(body).toString("base64url"), parts[3]].join("."));
      await page.click("button:has-text('読み込む')");
      await page.waitForSelector("text=学校の行事設定ではありません");
      check(true, "tampered event setting is refused");
      // 別の鍵で正しく署名した設定（偽の学校）も、登録した鍵と違うので読み込めない
      const { subtle } = globalThis.crypto;
      const pair = await subtle.generateKey({ name: "ECDSA", namedCurve: "P-256" }, true, ["sign", "verify"]);
      const raw = Buffer.from(await subtle.exportKey("raw", pair.publicKey)).subarray(1);
      const fakeBody = Buffer.from(body);
      const sig = Buffer.from(await subtle.sign({ name: "ECDSA", hash: "SHA-256" }, pair.privateKey, Buffer.concat([Buffer.from("TPL-EVENT-1"), fakeBody])));
      await page.fill("textarea[name=eventToken]", ["TLE1", raw.toString("base64url"), fakeBody.toString("base64url"), sig.toString("base64url")].join("."));
      await page.click("button:has-text('読み込む')");
      await page.waitForSelector("text=違う鍵で作った設定です");
      check(true, "event setting signed with another key is refused");
    });

    // 保護者2（同じ子）：1人の子につき1人まで → 要確認 → 記録する。続けて同じ画面を読むと「記録済み」
    text = await reception(p2video, async (page) => {
      await page.click("text=授業参観");
      const t = await scanResult(page, "p2-entry");
      check(t.includes("確かめてください") && t.includes("すでに1人入場"), "second guardian of the same child needs a check (limit 1)");
      await page.click("text=確かめたので入場を記録する");
      await page.waitForSelector("text=入場を記録しました");
      await page.click("text=次の人");
      return scanResult(page, "p2-again");
    });
    check(text.includes("記録済みのQR"), "the same QR (screenshot) is detected");

    // 紙の登録カード（3年1組2番 保護者1）
    // 印刷したカードの画像を使う
    await admin.click(".tabs >> text=登録カード");
    await admin.selectOption("select[name=printGrade]", "3");
    await admin.selectOption("select[name=printClass]", "1");
    await admin.click("button:text-is('3人分のカードを作る')");
    await admin.waitForSelector("[data-testid=card-sheet]");
    // 新しく作ったカードは別のカード（同じ番号でも別の鍵）
    const card21b = await readSvgQr(admin, slip("3年1組2番", 1));
    check(card21b !== card21, "each print makes new cards");
    const paperVideo = await toY4m(admin.locator(`[data-testid=slip][data-seat='3年1組2番'][data-slot='1'] .reg-qr`), "paper");
    await admin.click("text=閉じる");
    text = await reception(paperVideo, async (page) => {
      await page.click("text=授業参観");
      return scanResult(page, "paper");
    });
    check(text.includes("入場を記録しました") && text.includes("3年1組2番") && text.includes("紙の登録カード"), "paper registration card works at reception");

    // 保護者が7人以上の家庭：追加のカード（保護者7〜12）を作る → 受付で使える
    await admin.click(".tabs >> text=登録カード");
    await admin.selectOption("select[name=oneGrade]", "3");
    await admin.selectOption("select[name=oneClass]", "1");
    await admin.fill("input[name=oneNumber]", "10");
    await admin.click("[data-testid=pick-extra]");
    check(!(await admin.isChecked("input[name=oneRevoke]")), "choosing the extra cards turns off revoking");
    await admin.click("[data-testid=reissue] button:text-is('カードを作る')");
    await admin.waitForSelector("[data-testid=card-sheet]");
    const extraSlots = await admin.$$eval("[data-testid=slip]", (els) => els.map((e) => e.getAttribute("data-slot")).join(","));
    check(extraSlots === "7,8,9,10,11,12" && (await admin.locator("[data-testid=card-sheet]").count()) === 1, `extra cards for guardians 7-12 on one page (${extraSlots})`);
    check((await admin.locator("[data-testid=slip][data-slot='12']").innerText()).includes("保護者 12"), "card shows guardian 12");
    const extraVideo = await toY4m(admin.locator(`[data-testid=slip][data-seat='3年1組10番'][data-slot='12'] .reg-qr`), "extra");
    await admin.click("text=閉じる");
    // 12人分まとめて（印刷の画面を閉じると選び方は元に戻るので、選び直す）
    await admin.selectOption("select[name=oneGrade]", "3");
    await admin.selectOption("select[name=oneClass]", "1");
    await admin.fill("input[name=oneNumber]", "10");
    await admin.click("[data-testid=pick-extra]");
    for (const n of [1, 2, 3, 4, 5, 6]) await admin.check(`input[name=oneSlot${n}]`);
    await admin.click("[data-testid=reissue] button:text-is('カードを作る')");
    await admin.waitForSelector("[data-testid=card-sheet]");
    check(
      (await admin.locator("[data-testid=slip]").count()) === 12 && (await admin.locator("[data-testid=card-sheet]").count()) === 2,
      `12 guardian cards for one child print on 2 pages (${await admin.locator("[data-testid=slip]").count()} cards, ${await admin.locator("[data-testid=card-sheet]").count()} pages)`,
    );
    await admin.click("text=閉じる");
    text = await reception(extraVideo, async (page) => {
      await page.click("text=授業参観");
      return scanResult(page, "extra");
    });
    check(text.includes("入場を記録しました") && text.includes("3年1組10番") && text.includes("保護者12"), "guardian 12 card works at reception");

    // ---- 7. カードを無効にする → 行事設定を作り直して読み込む → 使えない
    await admin.click(".tabs >> text=カードの無効化");
    await admin.selectOption("select[name=rGrade]", "3");
    await admin.selectOption("select[name=rClass]", "1");
    await admin.selectOption("select[name=rNumber]", "2");
    await admin.fill("input[name=rNote]", "カード紛失");
    await admin.click("button:has-text('無効にする')");
    await admin.waitForSelector("text=カード紛失");
    await admin.click(".tabs >> text=行事");
    await admin.click("button:has-text('受付用の設定')");
    await admin.waitForSelector("[data-testid=event-token]");
    check((await admin.innerText("[data-testid=event-token]")).includes("無効にしたカード 1件"), "event setting includes the revocation");
    token = await admin.inputValue("textarea[name=eventToken]");
    fs.writeFileSync(`${S}/event.txt`, token);
    text = await reception(paperVideo, async (page) => {
      // ファイルから読み込む
      await page.click("[data-testid=load-more]");
      await page.setInputFiles("input[name=eventFile]", `${S}/event.txt`);
      await page.waitForSelector("text=新しい設定に更新しました");
      await page.click("text=授業参観");
      return scanResult(page, "revoked");
    });
    check(text.includes("無効にしたカードです"), "revoked card is refused after loading the new setting");

    // ---- 8. 退場（保護者1：開き直した新しいQR）
    await parent.reload();
    await parent.locator("[data-testid=pass-qr] svg").waitFor();
    await parent.waitForTimeout(500);
    const p1exit = await toY4m(parent.locator("[data-testid=pass-qr]"), "p1exit");
    text = await reception(p1exit, async (page) => {
      await page.click("text=授業参観");
      await page.click("[data-testid=mode-exit]");
      return scanResult(page, "p1-exit");
    });
    check(text.includes("退場を記録しました"), "parent 1 exit is recorded");

    // ---- 9. 番号で記録（手動）・対象外・記録の書き出し
    const csvPath = `${S}/records.csv`;
    await reception(null, async (page) => {
      await page.click("text=授業参観");
      await page.click(".tabs >> text=番号で記録");
      await page.selectOption("select[name=grade]", "3");
      await page.selectOption("select[name=class]", "1");
      await page.selectOption("select[name=number]", "3");
      await page.click("button:has-text('確認する')");
      let t = await scanResult(page, "manual");
      check(t.includes("職員が番号で記録"), "manual entry needs a staff check");
      await page.click("text=確かめたので入場を記録する");
      await page.click("text=次の人");
      await page.selectOption("select[name=grade]", "1");
      await page.click("button:has-text('確認する')");
      t = await scanResult(page, "not-target");
      check(t.includes("この行事の対象ではありません"), "grade 1 is not a target of this event");
      await page.click("text=記録しないで次へ");
      check((await page.innerText("[data-testid=counts]")).includes("入場 5人"), "reception counts 5 entries on this device");
      await page.click(".tabs button:has-text('記録（')");
      const [d] = await Promise.all([page.waitForEvent("download"), page.click("text=記録をCSVに書き出す")]);
      await d.saveAs(csvPath);
      await page.waitForSelector("text=書き出し済み 6件");
      check((await page.innerText("[data-testid=stored-fingerprint]")) === fingerprint, "reception shows the registered key check number");
      await page.screenshot({ path: `${S}/shots/reception-records.png`, fullPage: true });
    });
    const csv = fs.readFileSync(csvPath, "utf8");
    check(csv.split("\r\n").filter(Boolean).length === 7 && csv.includes("紙のカード") && csv.includes("手動"), "CSV has 6 records with the method");
    check(csv.split("\r\n")[0] === "\ufeff記録ID,行事ID,日付,時刻,入退,年度,学年,組,番号,保護者,方法,判定,メモ,受付,カードID,QR時刻,日時", "CSV columns are numbers and codes only (no names)");

    // ---- 10. 管理：記録を取り込む（2回取り込んでも増えない）
    await admin.click(".tabs >> text=記録");
    await admin.setInputFiles("input[name=recordFiles]", csvPath);
    await admin.waitForSelector("text=新しい記録 6件");
    await admin.setInputFiles("input[name=recordFiles]", csvPath);
    await admin.waitForSelector("text=新しい記録 0件");
    const summary = await admin.innerText("[data-testid=record-summary]");
    check(summary.includes("入場した保護者 5人") && summary.includes("子ども 4人分"), `admin merges the records (${summary})`);
    await admin.screenshot({ path: `${S}/shots/admin-records.png`, fullPage: true });

    // ---- 11. 鍵は30分で閉じる設定・バックアップ
    await admin.click(".tabs >> text=保存期間・バックアップ");
    const [bk] = await Promise.all([admin.waitForEvent("download"), admin.click("text=バックアップを保存する")]);
    await bk.saveAs(`${S}/backup.json`);
    const backup = JSON.parse(fs.readFileSync(`${S}/backup.json`, "utf8"));
    check(backup.events.length === 1 && backup.revocations.length === 1 && backup.records.length === 6 && !JSON.stringify(backup).includes(keyFile.data), "backup has events, revocations and records but not the key");

    // ---- 12. 外（通信なし）で受付：一度開いた端末なら、通信なしで開き直して記録・書き出しできる
    {
      const ctx = await chromium.launchPersistentContext(`${S}/reception-profile`, { viewport: { width: 420, height: 900 }, acceptDownloads: true });
      const page = ctx.pages()[0] ?? (await ctx.newPage());
      try {
        await page.goto(`${BASE}scan.html`);
        await page.waitForSelector("text=通信なしで使えます", { timeout: 20000 });
        await page.click("text=行事を切り替える");
        await page.waitForSelector("text=受付の画面をこの端末に保存しました", { timeout: 20000 });
        const ready = await page.innerText("[data-testid=readiness]");
        check(ready.includes("学校の鍵を登録済み") && ready.includes("今日の行事の設定：授業参観"), "reception shows it is ready to work outdoors");
        check((await page.getAttribute("link[rel=manifest]", "href")) === "./manifest-scan.webmanifest", "reception has its own install manifest");
        await ctx.setOffline(true);
        await page.reload();
        await page.waitForSelector("text=通信なしで使えます", { timeout: 10000 });
        await page.click("text=行事を切り替える");
        await page.waitForSelector("text=今は通信なしで動いています", { timeout: 10000 });
        await page.screenshot({ path: `${S}/shots/reception-offline.png`, fullPage: true });
        await page.click("button:has-text('授業参観')");
        await page.click(".tabs >> text=番号で記録");
        await page.selectOption("select[name=grade]", "3");
        await page.selectOption("select[name=class]", "2");
        await page.selectOption("select[name=number]", "7");
        await page.click("button:has-text('確認する')");
        await scanResult(page, "offline-manual");
        await page.click("text=確かめたので入場を記録する");
        check((await page.innerText("[data-testid=readiness]")).includes("通信なし"), "reception works with no connection");
        await page.waitForSelector("text=記録（7）");
        // 書き出していない記録があるのに閉じようとすると、確かめる
        let dialogType = null;
        page.once("dialog", (d) => {
          dialogType = d.type();
          d.accept();
        });
        await page.reload();
        check(dialogType === "beforeunload", "closing with unexported records asks first");
        await page.waitForSelector("text=行事を切り替える");
        await page.click(".tabs button:has-text('記録（')");
        const [d] = await Promise.all([page.waitForEvent("download"), page.click("text=記録をCSVに書き出す")]);
        await d.saveAs(`${S}/records-offline.csv`);
        await page.waitForSelector("text=書き出し済み 7件");
        const off = fs.readFileSync(`${S}/records-offline.csv`, "utf8");
        check(off.split("\r\n").filter(Boolean).length === 8 && off.includes(",3,2,7,"), "offline records are exported to CSV with no connection");
      } finally {
        await ctx.close();
      }
    }

    // ---- 13. バーコードリーダー（キーボードとして打ち込む機器）で読み取る
    {
      await parent.reload();
      await parent.locator("[data-testid=pass-qr] svg").waitFor();
      const parentQr = await readSvgQr(parent, "[data-testid=pass-qr] svg");
      check(parentQr && parentQr.startsWith("TL1."), "parent QR text is read");
      const usOnJis = (t) => t.replace(/[_=:]/g, (c) => ({ _: "=", "=": "^", ":": "+" })[c]);
      const swap = (t) => t.replace(/[A-Za-z]/g, (c) => (c === c.toUpperCase() ? c.toLowerCase() : c.toUpperCase()));
      const ctx = await chromium.launchPersistentContext(`${S}/reception-profile`, { viewport: { width: 420, height: 900 } });
      const page = ctx.pages()[0] ?? (await ctx.newPage());
      const reader = async (text) => {
        await page.keyboard.type(text, { delay: 1 });
        await page.keyboard.press("Enter");
      };
      const result = async () => {
        await page.waitForTimeout(400);
        return page.innerText("[data-testid=scan-result]");
      };
      try {
        await page.goto(`${BASE}scan.html`);
        await page.waitForSelector("text=行事を切り替える");
        // 「バーコードリーダー」に切り替えると、カメラを止めて「バーコードリーダー使用中」と出る
        await page.click("[data-testid=input-reader]");
        check(
          (await page.locator("video").count()) === 0 && (await page.innerText("[data-testid=reader-only]")).includes("バーコードリーダー使用中"),
          "switching to the barcode reader stops the camera and says so",
        );
        // 切り替えのボタンに入力の場所が残っていても読み取れる（Enter でボタンが押されない）
        await reader("X".repeat(120));
        let t = await result();
        check(t.includes("来校パスではありません"), "reader input that is not a pass is refused");
        // 結果を出したまま次を読み取ると、そのまま次の人へ進む
        await reader(parentQr);
        t = await result();
        check(t.includes("3年1組1番") && !t.includes("来校パスではありません"), `reader reads the parent's phone QR (${t.split("\n")[0]})`);
        if (await page.locator("text=記録しないで次へ").count()) {
          if (await page.locator("text=確かめたので").count()) {
            await reader(card12);
            await page.waitForSelector("text=前の人の確認が終わっていません");
            check(true, "reader does not skip a result that still needs a staff decision");
          }
          await page.click("button:has-text('記録しないで次へ')");
        }
        await reader(swap(usOnJis(card12)));
        t = await result();
        check(t.includes("3年1組1番") && t.includes("保護者2") && t.includes("紙の登録カード"), `reader with US keyboard setting and Caps Lock still reads the paper card (${t.split("\n")[0]})`);
        await page.screenshot({ path: `${S}/shots/reader.png`, fullPage: true });
        // 行事の設定もリーダーで読み込める
        await page.click("button:has-text('次の人'), button:has-text('記録しないで次へ')");
        await page.click("[data-testid=load-more]");
        await page.waitForSelector("[data-testid=load-event]");
        await reader(usOnJis(fs.readFileSync(`${S}/event.txt`, "utf8").trim()));
        await page.waitForSelector("text=同じ設定を読み込み済みです", { timeout: 10000 });
        check(true, "event setting QR can be read with the reader");
        // 設定は端末に残る（開き直してもリーダーのまま）。「カメラ」に戻すとカメラが動く
        await page.waitForSelector("[data-testid=reader-only]");
        check((await page.evaluate(() => localStorage.getItem("through-pass:reception-no-camera"))) === "1", "barcode reader setting is kept on the device");
        await page.click("[data-testid=input-camera]");
        await page.waitForSelector("video");
        check((await page.locator("[data-testid=reader-only]").count()) === 0, "camera can be switched back on");
      } finally {
        await ctx.close();
      }
    }

    // 公開するファイルに学校名・学校の鍵が入っていない
    const distText = execSync(`cat ${ROOT}/dist/*.html ${ROOT}/dist/assets/* ${ROOT}/dist/*.js`).toString();
    check(!distText.includes("テスト学校") && !distText.includes(keyFile.publicKey), "published files contain neither the school name nor the school key");

    console.log("ALL LOCAL E2E CHECKS PASSED");
  } finally {
    await browser.close();
    stopServer();
  }
})().catch((e) => {
  console.error(e);
  stopServer();
  process.exit(1);
});
