// 保護者向けの案内に入れる、実際のアプリの画面を撮る（見本のデータを使う）。
//   node scripts/manual-shots.cjs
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

async function box(page, selector, scale) {
  const b = await page.locator(selector).first().boundingBox();
  return [b.x * scale, b.y * scale, b.width * scale, b.height * scale];
}

(async () => {
  fs.mkdirSync(OUT, { recursive: true });
  execSync("npx vite build", { cwd: ROOT, stdio: "pipe" });
  const server = spawn("npx", ["vite", "preview", "--port", String(PORT), "--strictPort"], { cwd: ROOT, stdio: "ignore", detached: true });
  const browser = await chromium.launch();
  try {
    for (let i = 0; i < 50; i++) {
      try {
        if ((await fetch(BASE)).ok) break;
      } catch {}
      await new Promise((r) => setTimeout(r, 200));
    }
    // 見本の学校の鍵とカード（学校名は入れない）
    const actx = await browser.newContext({ viewport: { width: 1200, height: 900 }, acceptDownloads: true, deviceScaleFactor: 2 });
    const admin = await actx.newPage();
    await admin.goto(`${BASE}admin.html`);
    await admin.fill("input[name=newPassword]", PASSWORD);
    await admin.fill("input[name=newPassword2]", PASSWORD);
    await Promise.all([admin.waitForEvent("download"), admin.click("button:has-text('学校の鍵を作る')")]);
    await admin.waitForSelector("text=鍵ファイル");
    await admin.click(".tabs >> text=登録カード");
    await admin.waitForSelector("input[name=count-6-4]");
    const cardsFor = async (g, c, n) => {
      await admin.fill(`input[name=count-${g}-${c}]`, String(n));
      await admin.press(`input[name=count-${g}-${c}]`, "Tab");
      await admin.selectOption("select[name=printGrade]", String(g));
      await admin.selectOption("select[name=printClass]", String(c));
      await admin.click(`button:text-is('${n}人分のカードを作る')`);
      await admin.waitForSelector("[data-testid=card-sheet]");
    };
    const slip = (seat, slot) => `[data-testid=slip][data-seat='${seat}'][data-slot='${slot}']`;
    await cardsFor(3, 1, 8);
    const card3 = await readSvgQr(admin, `${slip("3年1組8番", 1)} .reg-qr svg`);
    const el = admin.locator(slip("3年1組8番", 1));
    await el.screenshot({ path: `${TMP}/card.png` });
    const eb = await el.boundingBox();
    const qb = await admin.locator(`${slip("3年1組8番", 1)} .reg-qr`).boundingBox();
    finish(`${TMP}/card.png`, `${OUT}/card.png`, [[(qb.x - eb.x) * 2, (qb.y - eb.y) * 2, qb.width * 2, qb.height * 2]], 760);
    await admin.click("text=閉じる");
    await cardsFor(1, 2, 5);
    const card1 = await readSvgQr(admin, `${slip("1年2組5番", 1)} .reg-qr svg`);
    if (!card3 || !card1) throw new Error("could not read the sample cards");

    // 保護者のスマホ
    const pctx = await browser.newContext({ ...devices["Pixel 7"], deviceScaleFactor: 2 });
    const parent = await pctx.newPage();
    const shot = async (name, qr, crop = 0) => {
      await parent.waitForTimeout(400);
      await parent.screenshot({ path: `${TMP}/${name}.png` });
      finish(`${TMP}/${name}.png`, `${OUT}/${name}.png`, qr ? [await box(parent, "[data-testid=pass-qr] svg", 2)] : [], 520, crop * 2);
    };
    await parent.goto(card3);
    await parent.waitForSelector("text=登録しました");
    await parent.locator("[data-testid=pass-qr] svg").waitFor();
    await shot("registered", true, 720);
    // すでに開いている画面で、もう1枚（兄弟姉妹）を読み取る（# だけが変わる）
    await parent.goto(card1);
    await parent.waitForSelector("text=1年2組5番 保護者1");
    await parent.goto(`${BASE}index.html`);
    await parent.waitForSelector("text=1年2組5番");
    await parent.locator("[data-testid=pass-qr] svg").waitFor();
    await shot("pass", true, 720);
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
