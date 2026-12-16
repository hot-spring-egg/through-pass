// 通しテスト：例外運用（設計書 9章）
// 紙のQR（発行・印刷 → 受付で1回だけ入場 → 退場）、オフラインの記録の送信、手動での入場・退場の記録
// 準備：データベースを初期化して `npm run dev`
const { chromium } = require("playwright");
const { execSync } = require("child_process");
const fs = require("fs");
const jsQR = require("jsqr");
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

/** 印刷画面のQRを読み取る（画像にしてから jsQR で読む） */
async function readPrintedQr(page) {
  const img = await page.evaluate(async () => {
    const svg = document.querySelector("[data-testid=paper-print] .paper-qr svg").outerHTML;
    const url = URL.createObjectURL(new Blob([svg], { type: "image/svg+xml" }));
    const im = new Image();
    await new Promise((ok) => {
      im.onload = ok;
      im.src = url;
    });
    const c = document.createElement("canvas");
    c.width = c.height = 400;
    const ctx = c.getContext("2d");
    ctx.fillStyle = "#fff";
    ctx.fillRect(0, 0, 400, 400);
    ctx.drawImage(im, 0, 0, 400, 400);
    return Array.from(ctx.getImageData(0, 0, 400, 400).data);
  });
  return jsQR(new Uint8ClampedArray(img), 400, 400).data;
}

(async () => {
  const browser = await chromium.launch();
  const ctx = await browser.newContext({ viewport: { width: 1200, height: 900 } });
  const admin = await ctx.newPage();
  admin.on("dialog", (d) => d.accept());
  const cdp = await ctx.newCDPSession(admin);
  await cdp.send("WebAuthn.enable");
  await cdp.send("WebAuthn.addVirtualAuthenticator", {
    options: { protocol: "ctap2", transport: "internal", hasResidentKey: true, hasUserVerification: true, isUserVerified: true, automaticPresenceSimulation: true },
  });
  await admin.goto(`${BASE}/staff`);
  await admin.fill("input[type=password]", "local-setup-token");
  await admin.click("text=パスキーを登録する");
  await admin.waitForURL("**/admin");

  // 名簿（スマホは登録しない）と今日の行事
  fs.writeFileSync(`${S}/roster-exc.csv`, "年,組,番号,兄弟グループ\n3,1,1,\n4,1,2,\n2,1,3,\n");
  await admin.click(".tabs >> text=取込");
  await admin.setInputFiles("input[name=roster]", `${S}/roster-exc.csv`);
  await admin.click("button:has-text('確認する')");
  await admin.click("button:has-text('登録する')");
  await admin.waitForSelector("text=続けて「カード発行」で");
  await admin.click(".tabs >> text=行事");
  await admin.click("text=行事を作成");
  await admin.fill("label:has-text('行事名') input", "音楽会");
  await admin.selectOption("label:has-text('区分') select", "学年公開");
  const rows = admin.locator("table tbody tr");
  await rows.nth(0).locator("td").nth(0).locator("input").fill("3・4年");
  await rows.nth(0).locator("td").nth(1).locator("input").fill("3年、4年");
  await rows.nth(0).locator("input[type=time]").nth(0).fill(jstHHMM(-30));
  await rows.nth(0).locator("input[type=time]").nth(1).fill(jstHHMM(60));
  await rows.nth(0).locator("input[type=time]").nth(2).fill(jstHHMM(90));
  await admin.selectOption("label:has-text('状態') select", "published");
  await admin.check("text=退場時にもスキャンする");
  await admin.click("button:has-text('保存')");
  await admin.waitForSelector("td:has-text('音楽会')");
  const eventId = sql("SELECT id FROM events")[0].id;

  // ---- 紙のQRを発行
  await admin.click("button:has-text('紙のQR・手動')");
  const panel = admin.locator("[data-testid=exceptions]");
  const find = async (g, k, n) => {
    await panel.locator("input[name=grade]").fill(String(g));
    await panel.locator("input[name=class]").fill(String(k));
    await panel.locator("input[name=number]").fill(String(n));
    await panel.locator("button:has-text('家族を探す')").click();
    await panel.locator("[data-testid=family-found]").waitFor();
  };
  await find(3, 1, 1);
  check((await panel.innerText()).includes("3年1組 1番"), "family found by number");
  const sentHash = admin.waitForRequest((r) => r.url().endsWith("/paper") && r.method() === "POST");
  await panel.locator("tr:has-text('家族1') button:has-text('紙のQRを発行')").click();
  await admin.waitForSelector("[data-testid=paper-print]");
  const req = await sentHash;
  const body = JSON.parse(req.postData());
  const token = await readPrintedQr(admin);
  check(/^TPP1\.pp_[a-z0-9]{16}\.[A-Za-z0-9_-]{32}$/.test(token), "printed paper QR holds the token");
  const secret = token.split(".")[2];
  check(!JSON.stringify(body).includes(secret) && /^[0-9a-f]{64}$/.test(body.secretHash), "only the hash of the secret is sent to the server");
  const rowsDb = JSON.stringify(sql("SELECT * FROM paper_passes")) + JSON.stringify(sql("SELECT * FROM audit_log"));
  check(!rowsDb.includes(secret), "the secret is not stored on the server");
  const printText = await admin.innerText("[data-testid=paper-print]");
  check(printText.includes("音楽会") && printText.includes("3年1組 1番") && printText.includes("家族1") && printText.includes("1回だけ"), "paper sheet shows event, number and one-time note");
  await admin.emulateMedia({ media: "print" });
  await admin.pdf({ path: `${S}/paper.pdf`, format: "A4", printBackground: true });
  await admin.emulateMedia({ media: "screen" });
  await admin.screenshot({ path: `${shots}/paper-print.png` });
  await admin.click("button:has-text('閉じる')");

  // ---- 受付：紙のQRで入場（1回だけ）→ 退場
  const scan = (tok, mode = "entry") =>
    admin.evaluate(
      async ({ tok, eventId, mode }) =>
        (await fetch("/api/scan", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ token: tok, eventId, mode }) })).json(),
      { tok, eventId, mode },
    );
  const r1 = await scan(token);
  check(r1.level === "ok" && r1.recorded && r1.paper && r1.children[0] === "3年1組 1番" && r1.slotNo === 1, "paper QR admits once");
  const r2 = await scan(token);
  check(r2.level === "ng" && r2.codes[0] === "paper_used", "the same paper QR cannot enter again");
  const forged = await scan(token.replace(/.$/, (ch) => (ch === "A" ? "B" : "A")));
  check(forged.level === "ng" && forged.codes[0] === "invalid", "a paper QR with a wrong secret is invalid");
  const r3 = await scan(token, "exit");
  check(r3.level === "ok" && r3.recorded, "the paper QR records the exit");
  const e1 = sql("SELECT method, exited_at FROM entries");
  check(e1.length === 1 && e1[0].method === "paper" && e1[0].exited_at, "entry stored as a paper entry");

  // ---- オフラインで読み取った紙のQRを送る（4年1組2番 家族2）
  await admin.click("button:has-text('紙のQR・手動')");
  await find(4, 1, 2);
  await panel.locator("tr:has-text('家族2') button:has-text('紙のQRを発行')").click();
  await admin.waitForSelector("[data-testid=paper-print]");
  const token2 = await readPrintedQr(admin);
  await admin.click("button:has-text('閉じる')");
  const pkg = await admin.evaluate(async (id) => (await fetch(`/api/scan/events/${id}/offline`)).json(), eventId);
  check(pkg.papers.length === 2 && pkg.papers.every((p) => /^[0-9a-f]{64}$/.test(p.hash)) && pkg.papers.find((p) => p.used), "offline package carries paper hashes and usage");
  const sync = (records) =>
    admin.evaluate(
      async (records) => (await fetch("/api/scan/sync", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ records }) })).json(),
      records,
    );
  const rec = { clientId: "r_paperpaperpaper01", mode: "entry", at: new Date().toISOString(), override: false, token: token2 };
  const s1 = await sync([rec]);
  check(s1.accepted.length === 1, "offline paper entry is accepted");
  const s2 = await sync([rec]);
  check(s2.accepted.length === 1 && sql("SELECT COUNT(*) AS n FROM entries WHERE method = 'paper'")[0].n === 2, "re-sending does not duplicate");
  const s3 = await sync([{ ...rec, clientId: "r_paperpaperpaper02" }]);
  check(s3.rejected[0]?.reason === "used", "another offline entry with a used paper QR is rejected");
  check((await scan(token2)).codes[0] === "paper_used", "after sync the paper QR is used online too");

  // ---- 手動の記録（2年1組3番：対象外の警告。4年1組2番 家族1：入場 → 退場）
  await admin.click("button:has-text('紙のQR・手動')");
  await find(2, 1, 3);
  check((await panel.innerText()).includes("この行事の対象ではありません"), "non-target family is warned");
  await find(4, 1, 2);
  await panel.locator("tr:has-text('家族1') button:has-text('入場を記録')").click();
  await panel.locator(".notice.ok:has-text('入場を記録しました')").waitFor();
  await panel.locator("tr:has-text('家族1') button:has-text('退場を記録')").waitFor();
  await admin.screenshot({ path: `${shots}/manual-entry.png`, fullPage: true });
  await panel.locator("tr:has-text('家族1') button:has-text('退場を記録')").click();
  await panel.locator(".notice.ok:has-text('退場を記録しました')").waitFor();
  const m = sql("SELECT override, exited_at FROM entries WHERE method = 'manual'");
  check(m.length === 1 && m[0].override === 1 && m[0].exited_at, "manual entry and exit are recorded as staff decisions");

  // CSV と操作ログ
  const csv = await admin.evaluate(async (id) => (await fetch(`/api/admin/events/${id}/entries.csv`)).text(), eventId);
  check(csv.includes("紙のQR") && csv.includes("手動"), "entries CSV shows the method");
  await admin.click(".tabs >> text=操作ログ");
  await admin.waitForSelector("td:has-text('紙のQRの発行')");
  await admin.waitForSelector("td:has-text('手動の入退校記録')");
  log("OK audit log shows paper issues and manual records");

  await browser.close();
  console.log("ALL EXCEPTIONS E2E CHECKS PASSED");
})().catch((e) => {
  console.error(e);
  process.exit(1);
});
