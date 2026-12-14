// 通しテスト：入校記録の保存期間（設計書 10章）
// 準備：データベースを初期化して `npx wrangler dev --test-scheduled`（定期処理を /cdn-cgi/handler/scheduled で呼ぶ）
const { chromium } = require("playwright");
const { execSync } = require("child_process");
const fs = require("fs");
const S = process.env.E2E_DIR || "/tmp/through-pass-e2e";
const BASE = process.env.BASE_URL || "http://localhost:8787";
fs.mkdirSync(S, { recursive: true });

const log = (...a) => console.log("•", ...a);
function check(cond, msg) {
  if (!cond) throw new Error("CHECK FAILED: " + msg);
  log("OK", msg);
}
const sql = (q) =>
  JSON.parse(
    execSync(`npx wrangler d1 execute DB --local --json --command "${q}"`, { env: { ...process.env, WRANGLER_SEND_METRICS: "false" }, stdio: "pipe" }).toString(),
  )[0].results;
const today = new Date(Date.now() + 9 * 3600e3).toISOString().slice(0, 10);
const Y = Number(today.slice(5, 7)) >= 4 ? Number(today.slice(0, 4)) : Number(today.slice(0, 4)) - 1;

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
  fs.writeFileSync(`${S}/roster-ret.csv`, "年,組,番号,兄弟グループ\n3,1,1,\n");
  await admin.click(".tabs >> text=取込");
  await admin.setInputFiles("input[name=roster]", `${S}/roster-ret.csv`);
  await admin.click("button:has-text('確認する')");
  await admin.click("button:has-text('登録する')");
  await admin.waitForSelector("text=続けて「カード発行」で");

  // 2年前の年度と前の年度の行事・入校記録・申込を作る
  const slot = sql("SELECT id, family_id FROM guardian_slots WHERE slot_no = 1")[0];
  const old = `${Y - 2}-06-01`;
  const prev = `${Y - 1}-06-01`;
  for (const [id, date] of [
    ["e_oldoldoldoldold1", old],
    ["e_prevprevprevpre", prev],
  ]) {
    sql(`INSERT INTO events (id, name, category, date, status, requires_rsvp) VALUES ('${id}', '運動会', '全校行事', '${date}', 'closed', 1)`);
    sql(`INSERT INTO entries (event_id, slot_id, family_id, entered_at) VALUES ('${id}', '${slot.id}', '${slot.family_id}', '${date}T01:00:00.000Z')`);
    sql(`INSERT INTO rsvps (event_id, family_id, attending, people, updated_at) VALUES ('${id}', '${slot.family_id}', 1, 1, '${date}T00:00:00.000Z')`);
  }

  // 管理画面：保存期間の表示と変更
  await admin.click(".tabs >> text=操作ログ");
  const card = admin.locator("[data-testid=retention]");
  await card.waitFor();
  const t = await card.innerText();
  check(t.includes(`${Y - 1}年4月1日より前`) && t.includes(`${Y - 2}年6月1日`), "retention card shows the cutoff and the oldest record");
  await card.locator("select[name=retentionYears]").selectOption("3");
  await card.locator("button:has-text('変更する')").click();
  await card.locator("text=変更しました").waitFor();
  check((await card.innerText()).includes(`${Y - 3}年4月1日より前`), "changing the period moves the cutoff");
  await admin.evaluate(() => fetch("/cdn-cgi/handler/scheduled?cron=*/5+*+*+*+*"));
  check(sql("SELECT COUNT(*) AS n FROM entries")[0].n === 2, "with 3 years nothing is deleted");

  // 1年に戻す → 定期処理で2年前の年度の記録だけ消える
  await card.locator("select[name=retentionYears]").selectOption("1");
  await card.locator("button:has-text('変更する')").click();
  await admin.waitForFunction((y) => document.querySelector("[data-testid=retention]").innerText.includes(`${y}年4月1日より前`), Y - 1);
  const res = await admin.evaluate(async () => (await fetch("/cdn-cgi/handler/scheduled?cron=*/5+*+*+*+*")).status);
  check(res === 200, "scheduled job ran");
  const left = sql("SELECT event_id FROM entries");
  check(left.length === 1 && left[0].event_id === "e_prevprevprevpre", "only records past the retention period are deleted");
  check(sql("SELECT COUNT(*) AS n FROM rsvps")[0].n === 1, "old RSVPs are deleted too");
  check(sql("SELECT COUNT(*) AS n FROM events")[0].n === 2, "events themselves are kept");
  const audit = sql("SELECT detail FROM audit_log WHERE action = 'retention.purge'");
  check(audit.length === 1 && JSON.parse(audit[0].detail).entries === 1, "purge is in the audit log");
  await admin.evaluate(() => fetch("/cdn-cgi/handler/scheduled?cron=*/5+*+*+*+*"));
  check(sql("SELECT COUNT(*) AS n FROM audit_log WHERE action = 'retention.purge'")[0].n === 1, "nothing more to delete on the next run");
  await admin.reload();
  await admin.click(".tabs >> text=操作ログ");
  await admin.waitForSelector("td:has-text('保存期間を過ぎた入校記録の削除（自動）')");
  await admin.waitForSelector("td:has-text('入校記録の保存期間の変更')");
  log("OK audit log labels");

  await browser.close();
  console.log("ALL RETENTION E2E CHECKS PASSED");
})().catch((e) => {
  console.error(e);
  process.exit(1);
});
