// 通しテスト：オフライン受付（判定用データの取り込み → 圏外で画面を開き直す → 端末の中で判定・記録 → 通信が戻ったら送信）
// と、保護者のスマホが圏外のときのQR表示。
// 準備：データベースを初期化して `npm run dev`（ffmpeg が必要）
const { chromium, devices } = require("playwright");
const { execSync } = require("child_process");
const fs = require("fs");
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
  const d = new Date(Date.now() + 9 * 3600e3 + offsetMin * 60e3);
  return d.toISOString().slice(11, 16);
}

/** 白い画面（QRなし）の動画 */
function blankY4m() {
  const f = `${S}/blank.y4m`;
  execSync(`ffmpeg -loglevel error -y -f lavfi -i color=c=white:s=640x480:r=10 -t 3 -pix_fmt yuv420p ${f}`);
  return f;
}
async function qrToY4m(page, file) {
  const png = `${S}/${file}.png`;
  await page.locator("[data-testid=pass-qr]").screenshot({ path: png });
  execSync(`ffmpeg -loglevel error -y -loop 1 -i ${png} -vf "scale=480:480,pad=640:480:80:0:white,format=yuv420p" -t 6 -r 10 ${S}/${file}.y4m`);
  return `${S}/${file}.y4m`;
}

/** 受付端末（同じプロファイルを使い回して、IndexedDB と Service Worker のキャッシュを残す） */
async function reception(y4m, cookies, offline) {
  const ctx = await chromium.launchPersistentContext(`${S}/reception-profile`, {
    args: ["--use-fake-device-for-media-stream", "--use-fake-ui-for-media-stream", `--use-file-for-fake-video-capture=${y4m}`],
    permissions: ["camera"],
    viewport: { width: 420, height: 900 },
  });
  await ctx.addCookies(cookies);
  const page = ctx.pages()[0] ?? (await ctx.newPage());
  if (offline) await ctx.setOffline(true);
  return { ctx, page };
}

(async () => {
  const browser = await chromium.launch();
  const adminCtx = await browser.newContext({ viewport: { width: 1200, height: 900 } });
  const admin = await adminCtx.newPage();
  admin.on("dialog", (d) => d.accept());
  const cdp = await adminCtx.newCDPSession(admin);
  await cdp.send("WebAuthn.enable");
  await cdp.send("WebAuthn.addVirtualAuthenticator", {
    options: { protocol: "ctap2", transport: "internal", hasResidentKey: true, hasUserVerification: true, isUserVerified: true, automaticPresenceSimulation: true },
  });
  await admin.goto(`${BASE}/staff`);
  await admin.fill("input[type=password]", "local-setup-token");
  await admin.click("text=パスキーを登録する");
  await admin.waitForURL("**/admin");

  // 名簿 → カード発行
  fs.writeFileSync(`${S}/roster-offline.csv`, "年,組,番号,兄弟グループ\n3,1,1,\n4,1,2,\n");
  await admin.click(".tabs >> text=取込");
  await admin.setInputFiles("input[name=roster]", `${S}/roster-offline.csv`);
  await admin.click("button:has-text('確認する')");
  await admin.click("button:has-text('登録する')");
  await admin.waitForSelector("text=続けて「カード発行」で");
  await admin.click(".tabs >> text=カード発行");
  await admin.click("button:has-text('発行して印刷する')");
  await admin.waitForSelector("[data-testid=card-print]");
  const codes = await admin.locator("[data-testid=reg-code]").allInnerTexts();
  await admin.click("button:has-text('閉じる')");

  // 今日の行事（3・4年、受付中）
  await admin.click(".tabs >> text=行事");
  await admin.click("text=行事を作成");
  await admin.fill("label:has-text('行事名') input", "学習発表会");
  await admin.selectOption("label:has-text('区分') select", "学年公開");
  const rows = admin.locator("table tbody tr");
  await rows.nth(0).locator("td").nth(0).locator("input").fill("3・4年");
  await rows.nth(0).locator("td").nth(1).locator("input").fill("3年、4年");
  await rows.nth(0).locator("input[type=time]").nth(0).fill(jstHHMM(-30));
  await rows.nth(0).locator("input[type=time]").nth(1).fill(jstHHMM(60));
  await rows.nth(0).locator("input[type=time]").nth(2).fill(jstHHMM(90));
  await admin.selectOption("label:has-text('状態') select", "published");
  await admin.click("button:has-text('保存')");
  await admin.waitForSelector("td:has-text('学習発表会')");
  const eventId = sql("SELECT id FROM events")[0].id;
  log("OK event created");

  // 保護者の登録（3年の家族）
  const parentCtx = await browser.newContext({ ...devices["Pixel 7"] });
  const parent = await parentCtx.newPage();
  await parent.goto(`${BASE}/join#${codes[0]}`);
  await parent.click("button:has-text('このスマホを登録する')");
  await parent.waitForSelector("text=登録が完了しました");
  await parent.goto(`${BASE}/`);
  await parent.locator("[data-testid=pass-qr] svg").waitFor();
  log("OK parent sees the QR online");

  // ---- 保護者：圏外で開き直してもQRが出る
  await parent.waitForTimeout(1500); // Service Worker のキャッシュを待つ
  await parentCtx.setOffline(true);
  await parent.reload();
  await parent.locator("[data-testid=pass-qr] svg").waitFor({ timeout: 15000 });
  check((await parent.innerText("main")).includes("通信できないため"), "parent: QR shown offline from today's saved data");
  await parent.screenshot({ path: `${shots}/offline-parent.png` });
  await parentCtx.setOffline(false);

  // ---- 受付：通信できるうちに判定用データを取り込む（カメラにはQRを映さない）
  const cookies = await adminCtx.cookies();
  let r = await reception(blankY4m(), cookies, false);
  await r.page.goto(`${BASE}/scan`);
  await r.page.waitForSelector("[data-testid=offline-status]:has-text('取得')");
  check((await r.page.innerText("[data-testid=offline-status]")).includes("対象 2家族"), "package covers the targeted families");
  await r.page.waitForTimeout(1500);
  const cached = await r.page.evaluate(async () => !!(await caches.match("/scan")));
  check(cached, "reception page is cached for offline use");
  await r.ctx.close();
  const pkgAudit = sql("SELECT COUNT(*) AS n FROM audit_log WHERE action = 'scan.offline'")[0].n;
  check(pkgAudit === 1, "package download is in the audit log");

  // ---- 受付：圏外で開き直す → 端末の中で判定して記録
  const y1 = await qrToY4m(parent, "offline-qr");
  r = await reception(y1, cookies, true);
  await r.page.goto(`${BASE}/scan`);
  await r.page.waitForSelector("[data-testid=offline-badge]", { timeout: 15000 });
  const res = r.page.locator("[data-testid=scan-result]");
  await res.waitFor({ timeout: 20000 });
  const t1 = await res.innerText();
  await r.page.screenshot({ path: `${shots}/offline-scan-ok.png` });
  check(t1.includes("入校可") && t1.includes("3年1組 1番") && t1.includes("この端末で判定しました"), "offline scan judged on the device");
  await r.page.waitForSelector("[data-testid=pending-records]:has-text('1件')");
  check(sql("SELECT COUNT(*) AS n FROM entries")[0].n === 0, "nothing reaches the server while offline");

  // 同じQRをもう一度 → 端末の記録で「入校済み」→ 許可して記録
  await res.waitFor({ state: "detached" });
  await res.waitFor({ timeout: 20000 });
  const t2 = await res.innerText();
  check(t2.includes("入校済みです"), "second offline scan warns already entered (device records)");
  await r.page.click("text=許可して記録");
  await r.page.waitForSelector("[data-testid=pending-records]:has-text('2件')");
  await r.page.screenshot({ path: `${shots}/offline-pending.png` });
  const queued = await r.page.evaluate(
    () =>
      new Promise((ok) => {
        const q = indexedDB.open("through-pass-reception", 1);
        q.onsuccess = () => {
          const g = q.result.transaction("queue").objectStore("queue").getAll();
          g.onsuccess = () => ok(g.result);
        };
      }),
  );
  check(queued.length === 2 && queued.every((x) => x.token.startsWith("TP1.")), "records with the scanned QR are kept on the device");

  // ---- 通信が戻る → 自動で送信
  await r.ctx.setOffline(false);
  await r.page.evaluate(() => window.dispatchEvent(new Event("online")));
  await r.page.waitForSelector("[data-testid=pending-records]", { state: "detached", timeout: 30000 });
  const entries = sql("SELECT entered_at, exited_at, override, offline FROM entries ORDER BY entered_at");
  check(entries.length === 2 && entries.every((e) => e.offline === 1), "both records synced as offline entries");
  check(entries[0].exited_at === entries[1].entered_at && entries[1].exited_at === null && entries[1].override === 1, "second entry closes the first and keeps the staff override");

  // 同じ記録をもう一度送っても増えない／改ざんしたQRは受け付けない
  const resend = await r.page.evaluate(async (records) => {
    const res = await fetch("/api/scan/sync", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ records }) });
    return res.json();
  }, queued.map((x) => ({ clientId: x.clientId, mode: x.mode, at: x.at, override: x.override, token: x.token })));
  check(resend.accepted.length === 2 && sql("SELECT COUNT(*) AS n FROM entries")[0].n === 2, "re-sending the same records does not duplicate entries");
  const forged = queued[0].token.replace(/\.[^.]+$/, "." + "A".repeat(86));
  const bad = await r.page.evaluate(async (token) => {
    const res = await fetch("/api/scan/sync", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ records: [{ clientId: "r_forgedforgedforged", mode: "entry", at: new Date().toISOString(), override: true, token }] }),
    });
    return res.json();
  }, forged);
  check(bad.accepted.length === 0 && bad.rejected[0].reason === "invalid", "a forged QR is rejected on sync");
  const old = await r.page.evaluate(async (q) => {
    const res = await fetch("/api/scan/sync", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ records: [{ clientId: "r_latelatelatelate", mode: "entry", at: new Date(Date.now() - 3600e3).toISOString(), override: false, token: q }] }),
    });
    return res.json();
  }, queued[0].token);
  check(old.rejected[0]?.reason === "time", "a record far from the QR time is rejected");
  check(sql("SELECT COUNT(*) AS n FROM entries")[0].n === 2, "rejected records are not stored");

  // 管理画面：CSV と操作ログ
  const csv = await admin.evaluate(async (id) => (await fetch(`/api/admin/events/${id}/entries.csv`)).text(), eventId);
  check(csv.includes("オフライン") && csv.split("\n")[1].trim().split(",")[5] === "あり", "entries CSV marks offline records");
  await admin.click(".tabs >> text=操作ログ");
  await admin.waitForSelector("td:has-text('受付：オフラインの記録の送信')");
  log("OK audit log shows the sync");

  // ログアウトすると判定用データは消える（送っていない記録は残す）
  await r.page.evaluate(
    () =>
      new Promise((ok) => {
        const q = indexedDB.open("through-pass-reception", 1);
        q.onsuccess = () => {
          const t = q.result.transaction("queue", "readwrite");
          t.objectStore("queue").put({ clientId: "r_keepkeepkeepkeep", at: "x" });
          t.oncomplete = () => ok();
        };
      }),
  );
  await r.page.goto(`${BASE}/staff`);
  await r.page.click("button:has-text('ログアウト')");
  await r.page.waitForSelector("text=パスキーでログイン");
  const left = await r.page.evaluate(
    () =>
      new Promise((ok) => {
        const q = indexedDB.open("through-pass-reception", 1);
        q.onsuccess = () => {
          const t = q.result.transaction(["packages", "queue"]);
          const a = t.objectStore("packages").count();
          const b = t.objectStore("queue").count();
          t.oncomplete = () => ok({ packages: a.result, queue: b.result });
        };
      }),
  );
  check(left.packages === 0 && left.queue === 1, "logout removes the offline data but keeps unsent records");
  await r.ctx.close();
  await browser.close();
  console.log("ALL OFFLINE E2E CHECKS PASSED");
})().catch((e) => {
  console.error(e);
  process.exit(1);
});
