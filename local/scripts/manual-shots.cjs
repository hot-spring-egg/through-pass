// 説明書（教職員向け・保護者向け）に入れる、実際のアプリの画面を撮る（見本のデータを使う）。
//   node scripts/manual-shots.cjs
// 管理画面は、校務用パソコンで使うファイル版（dist/admin-offline.html）を撮る。
// できた画像は src/client/manual/img/ に保存される。
// 見本のQRを読み取って登録されないよう、QRはぼかし、「見本」と入れる。
const { chromium, devices } = require("playwright");
const { execSync, spawn } = require("child_process");
const fs = require("fs");
const path = require("path");
const jsQR = require("jsqr");

const ROOT = path.resolve(__dirname, "..");
const OUT = path.join(ROOT, "src/client/manual/img");
const TMP = fs.mkdtempSync("/tmp/manual-shots-");
const PORT = 4174;
const BASE = `http://localhost:${PORT}/`;
const PASSWORD = "sample-only-" + Math.random().toString(36).slice(2);

async function readSvgQr(page, selector) {
  const img = await page.evaluate(async (sel) => {
    const svg = document.querySelector(sel).outerHTML;
    const url = URL.createObjectURL(new Blob([svg], { type: "image/svg+xml" }));
    const im = new Image();
    await new Promise((ok) => ((im.onload = ok), (im.src = url)));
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

/** QRの場所をぼかして「見本」と入れ、幅 width の PNG にする */
function finish(src, dest, boxes, width, crop = 0) {
  const py = `
import sys, json
from PIL import Image, ImageDraw, ImageFont, ImageFilter
src, dest, boxes, width, crop = sys.argv[1], sys.argv[2], json.loads(sys.argv[3]), int(sys.argv[4]), int(sys.argv[5])
im = Image.open(src).convert("RGB")
if crop > 0:
    im = im.crop((0, 0, im.width, min(crop, im.height)))
for b in boxes:
    x, y, w, h = [int(round(v)) for v in b]
    region = im.crop((x, y, x + w, y + h))
    small = region.resize((max(1, w // 14), max(1, h // 14)), Image.NEAREST).filter(ImageFilter.GaussianBlur(1))
    im.paste(small.resize((w, h), Image.NEAREST), (x, y))
    d = ImageDraw.Draw(im)
    fs = max(18, w // 5)
    try:
        font = ImageFont.truetype("/usr/share/fonts/opentype/ipafont-gothic/ipag.ttf", fs)
    except Exception:
        font = ImageFont.truetype("/usr/share/fonts/opentype/noto/NotoSansCJK-Bold.ttc", fs)
    tw = d.textlength("見本", font=font)
    pad = fs // 4
    cx, cy = x + w / 2, y + h / 2
    d.rounded_rectangle((cx - tw / 2 - pad, cy - fs / 2 - pad, cx + tw / 2 + pad, cy + fs / 2 + pad * 1.6), radius=pad, fill=(179, 38, 30))
    d.text((cx - tw / 2, cy - fs / 2 - pad * 0.2), "見本", font=font, fill="white")
im = im.resize((width, int(im.height * width / im.width)), Image.LANCZOS)
im.quantize(colors=96, method=Image.MEDIANCUT).save(dest, optimize=True)
`;
  fs.writeFileSync(`${TMP}/finish.py`, py);
  execSync(`python3 ${TMP}/finish.py ${JSON.stringify(src)} ${JSON.stringify(dest)} '${JSON.stringify(boxes)}' ${width} ${crop}`);
}


const APP_URL = "https://hot-spring-egg.github.io/through-pass/"; // 画面に出るアドレス（カードのQRの中身）
const shown = (url) => url.replace(APP_URL, BASE + "index.html"); // 撮影ではローカルのサーバーで開く
const today = new Date(Date.now() + 9 * 3600e3).toISOString().slice(0, 10);
// 画面の時刻は、行事のある朝（今日の 10:05）にそろえる
const FAKE_NOW = new Date(`${today}T10:05:00+09:00`);

/** 要素を撮る。blur の中のQRはぼかして「見本」と入れる。crop は表示上の高さ（CSSピクセル）で切る */
async function snap(page, name, sel, { blur = [], width = 900, crop = 0 } = {}) {
  const loc = page.locator(sel).first();
  await loc.scrollIntoViewIfNeeded();
  await page.waitForTimeout(250);
  const eb = await loc.boundingBox();
  await loc.screenshot({ path: `${TMP}/${name}.png` });
  const boxes = [];
  for (const b of blur) {
    for (const l of await page.locator(`${sel} ${b}`).all()) {
      const q = await l.boundingBox();
      if (q) boxes.push([(q.x - eb.x) * 2, (q.y - eb.y) * 2, q.width * 2, q.height * 2]);
    }
  }
  finish(`${TMP}/${name}.png`, `${OUT}/${name}.png`, boxes, width, crop * 2);
}

(async () => {
  fs.mkdirSync(OUT, { recursive: true });
  execSync("npm run build", { cwd: ROOT, stdio: "pipe", env: { ...process.env, VITE_APP_URL: APP_URL } });
  const server = spawn("npx", ["vite", "preview", "--port", String(PORT), "--strictPort"], { cwd: ROOT, stdio: "ignore", detached: true });
  const browser = await chromium.launch();
  try {
    for (let i = 0; i < 50; i++) {
      try {
        if ((await fetch(BASE)).ok) break;
      } catch {}
      await new Promise((r) => setTimeout(r, 200));
    }
    // ---- 管理画面（校務用パソコンのファイル版）。見本の学校の鍵とカード（学校名は入れない）
    const actx = await browser.newContext({ viewport: { width: 1100, height: 1400 }, acceptDownloads: true, deviceScaleFactor: 2 });
    await actx.clock.setFixedTime(FAKE_NOW);
    const admin = await actx.newPage();
    await admin.goto("file://" + path.join(ROOT, "dist/admin-offline.html"));
    await admin.fill("input[name=newPassword]", PASSWORD);
    await admin.fill("input[name=newPassword2]", PASSWORD);
    await Promise.all([admin.waitForEvent("download"), admin.click("button:has-text('学校の鍵を作る')")]);
    await admin.waitForSelector("[data-testid=key-fingerprint]");
    await snap(admin, "s-key", "body", { crop: 620 });
    await admin.click(".tabs >> text=登録カード");
    await admin.waitForSelector("input[name=count-6-4]");
    const setCount = async (g, c, n) => {
      await admin.fill(`input[name=count-${g}-${c}]`, String(n));
      await admin.press(`input[name=count-${g}-${c}]`, "Tab");
    };
    await setCount(3, 1, 8);
    await setCount(1, 2, 5);
    await admin.selectOption("select[name=printGrade]", "3");
    await admin.selectOption("select[name=printClass]", "1");
    await admin.evaluate(() => document.activeElement && document.activeElement.blur());
    await snap(admin, "s-cards", "main", { crop: 1250 });
    const cardsFor = async (g, c, n) => {
      await admin.selectOption("select[name=printGrade]", String(g));
      await admin.selectOption("select[name=printClass]", String(c));
      await admin.click(`button:text-is('${n}人分のカードを作る')`);
      await admin.waitForSelector("[data-testid=card-sheet]");
    };
    const slip = (seat, slot) => `[data-testid=slip][data-seat='${seat}'][data-slot='${slot}']`;
    await cardsFor(3, 1, 8);
    const card3 = await readSvgQr(admin, `${slip("3年1組8番", 1)} .reg-qr svg`);
    await snap(admin, "card", slip("3年1組8番", 1), { blur: [".reg-qr"], width: 760 });
    await snap(admin, "s-sheet", "[data-testid=card-sheet]:has([data-seat='3年1組8番'])", { blur: [".reg-qr"], width: 700 });
    await admin.click("text=閉じる");
    await cardsFor(1, 2, 5);
    const card1 = await readSvgQr(admin, `${slip("1年2組5番", 1)} .reg-qr svg`);
    if (!card3 || !card1) throw new Error("could not read the sample cards");
    await admin.click("text=閉じる");

    // 行事
    await admin.click(".tabs >> text=行事");
    await admin.click("text=行事を作る");
    await admin.fill("input[name=name]", "授業参観");
    await admin.fill("input[name=date]", today);
    await admin.selectOption("select[name=maxPerChild]", "1");
    await admin.fill("input[name=wLabel]", "3年");
    await admin.fill("input[name=wOpen]", "09:30");
    await admin.fill("input[name=wExit]", "11:30");
    await admin.uncheck("input[name=tAll]");
    await admin.check("input[name=t3]");
    await snap(admin, "s-event", "main");
    await admin.click("text=保存する");
    await admin.waitForSelector("[data-testid=event-token]");
    const token = await admin.inputValue("textarea[name=eventToken]");
    await snap(admin, "s-event-qr", "[data-testid=event-token]", { blur: [".qr"] });

    // ---- 保護者のスマホ
    const pctx = await browser.newContext({ ...devices["Pixel 7"], deviceScaleFactor: 2 });
    await pctx.clock.setFixedTime(FAKE_NOW);
    const parent = await pctx.newPage();
    const phone = async (name) => {
      await parent.waitForTimeout(400);
      await parent.screenshot({ path: `${TMP}/${name}.png` });
      const q = await parent.locator("[data-testid=pass-qr] svg").first().boundingBox();
      finish(`${TMP}/${name}.png`, `${OUT}/${name}.png`, [[q.x * 2, q.y * 2, q.width * 2, q.height * 2]], 520, 720 * 2);
    };
    await parent.goto(shown(card3));
    await parent.waitForSelector("text=登録しました");
    await parent.locator("[data-testid=pass-qr] svg").waitFor();
    const passToken = await readSvgQr(parent, "[data-testid=pass-qr] svg");
    await phone("registered");
    // すでに開いている画面で、もう1枚（兄弟姉妹）を読み取る（# だけが変わる）
    await parent.goto(shown(card1));
    await parent.waitForSelector("text=1年2組5番 保護者1");
    await parent.goto(`${BASE}index.html`);
    await parent.waitForSelector("text=1年2組5番");
    await parent.locator("[data-testid=pass-qr] svg").waitFor();
    await phone("pass");

    // ---- 受付の端末（カメラの代わりにバーコードリーダーの入力で読み取る）
    const rctx = await browser.newContext({ viewport: { width: 600, height: 1100 }, deviceScaleFactor: 2, acceptDownloads: true });
    await rctx.clock.setFixedTime(FAKE_NOW);
    await rctx.addInitScript(() => localStorage.setItem("through-pass:reception-no-camera", "1"));
    const rec = await rctx.newPage();
    await rec.goto(`${BASE}scan.html`);
    await rec.click("summary:has-text('文字列を貼り付ける')");
    await rec.fill("textarea[name=eventToken]", token);
    await rec.click("details button:has-text('読み込む')");
    await rec.waitForSelector("[data-testid=trust-key]");
    await snap(rec, "s-trust", "[data-testid=trust-key]", { width: 600 });
    await rec.click("text=同じなので登録する");
    await rec.waitForSelector("text=行事を切り替える");
    await rec.click("text=行事を切り替える");
    await rec.waitForSelector("text=受付の画面をこの端末に保存しました", { timeout: 20000 });
    await snap(rec, "s-ready", "main", { width: 600, crop: 390 });
    await rec.click("button:has-text('授業参観')");
    await rec.waitForSelector("text=行事を切り替える");
    const result = async (name) => {
      await rec.locator("[data-testid=scan-result]").waitFor();
      await snap(rec, name, "[data-testid=scan-result]", { width: 600 });
    };
    await rec.waitForTimeout(800); // 受付の画面が開ききってから読み取る
    await rec.keyboard.type(passToken, { delay: 1 });
    await rec.keyboard.press("Enter");
    await result("s-ok");
    await rec.click("button:has-text('次の人')");
    const manual = async (g, c, n) => {
      await rec.click(".tabs >> text=番号で記録");
      await rec.selectOption("select[name=grade]", String(g));
      await rec.selectOption("select[name=class]", String(c));
      await rec.selectOption("select[name=number]", String(n));
      await rec.click("button:has-text('確認する')");
    };
    await manual(3, 1, 2);
    await result("s-warn");
    await rec.click("text=確かめたので入場を記録する");
    await rec.click("button:has-text('次の人')");
    await manual(1, 1, 1);
    await result("s-ng");
    await rec.click("button:has-text('記録しないで次へ')");
    await rec.click(".tabs button:has-text('記録（')");
    const [d] = await Promise.all([rec.waitForEvent("download"), rec.click("text=記録をCSVに書き出す")]);
    await d.saveAs(`${TMP}/records.csv`);
    await rec.waitForSelector("text=書き出し済み");
    await snap(rec, "s-records", ".card:has(button:has-text('記録をCSVに書き出す'))", { width: 600, crop: 260 });

    // ---- 管理画面：記録を取り込む
    await admin.click(".tabs >> text=記録");
    await admin.setInputFiles("input[name=recordFiles]", `${TMP}/records.csv`);
    await admin.waitForSelector("text=新しい記録");
    await snap(admin, "s-admin-records", "main", { crop: 560 });

    console.log("saved:", fs.readdirSync(OUT).map((f) => `${f} ${Math.round(fs.statSync(path.join(OUT, f)).size / 1024)}KB`).join(", "));
  } finally {
    await browser.close();
    try {
      process.kill(-server.pid);
    } catch {}
    fs.rmSync(TMP, { recursive: true, force: true });
  }
})().catch((e) => {
  console.error(e);
  process.exit(1);
});
