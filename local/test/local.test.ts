import { describe, expect, it } from "vitest";
import { allSeats, classSeats, isSeat, seatLabel } from "../src/shared/roster";
import { createSchoolKey, parseKeyFile, unlockKeyFile } from "../src/shared/keyfile";
import {
  cardUrl,
  importCardKey,
  importSchoolPublicKey,
  issueCard,
  makePassToken,
  parseCardPayload,
  parseCert,
  signPayload,
  verifyCert,
  verifyPayload,
  verifyScanned,
  certId,
  keyFingerprint,
  type CardInfo,
} from "../src/shared/crypto";
import { eventFromJson, eventToJson, validateEvent, type EventConfig } from "../src/shared/event";
import { judge, type EntryRecord } from "../src/shared/judge";
import { csvToRecords, recordsToCsv } from "../src/shared/csv";
import { fromB64url, toB64url } from "../src/shared/b64";
import { scanCandidates } from "../src/shared/scan-text";

const ITER = 1000; // テストでは速くする

async function school() {
  const k = await createSchoolKey("correct horse battery", ITER);
  return { ...k, pub: await importSchoolPublicKey(k.publicKey) };
}

// 2026-06-10 10:00 JST
const NOW = new Date("2026-06-10T01:00:00Z");
const nowSec = Math.floor(NOW.getTime() / 1000);

function info(over: Partial<CardInfo> = {}): CardInfo {
  return { year: 2026, grade: 3, class: 1, number: 8, slot: 2, issued: nowSec - 86400 * 30, ...over };
}

function event(over: Partial<EventConfig> = {}): EventConfig {
  return {
    v: 1,
    id: "ev0001",
    name: "授業参観",
    date: "2026-06-10",
    maxPerChild: 2,
    allowReentry: false,
    windows: [
      { label: "低学年", open: "09:00", close: "10:30", exit: "11:00", targets: [{ grade: 1, class: null }, { grade: 2, class: null }] },
      { label: "3年", open: "09:30", close: null, exit: "11:30", targets: [{ grade: 3, class: null }] },
      { label: "3年1組", open: "09:45", close: null, exit: "12:00", targets: [{ grade: 3, class: 1 }] },
    ],
    revoked: [],
    madeAt: nowSec - 3600,
    ...over,
  };
}

describe("roster", () => {
  it("6学年 × 4クラス × 40番 = 960", () => {
    const all = allSeats();
    expect(all).toHaveLength(960);
    expect(all[0]).toEqual({ grade: 1, class: 1, number: 1 });
    expect(all.at(-1)).toEqual({ grade: 6, class: 4, number: 40 });
    expect(new Set(all.map(seatLabel)).size).toBe(960);
  });
  it("範囲外は無効", () => {
    expect(isSeat({ grade: 7, class: 1, number: 1 })).toBe(false);
    expect(isSeat({ grade: 1, class: 5, number: 1 })).toBe(false);
    expect(isSeat({ grade: 1, class: 1, number: 41 })).toBe(false);
    expect(classSeats(2, 3, 50)).toHaveLength(40);
    expect(classSeats(2, 3, 33).at(-1)).toEqual({ grade: 2, class: 3, number: 33 });
  });
});

describe("key file", () => {
  it("パスワードで開ける・違うと開けない", async () => {
    const k = await createSchoolKey("correct horse battery", ITER);
    expect(k.file.school).toBe("");
    const f = parseKeyFile(JSON.stringify(k.file))!;
    expect(f).not.toBeNull();
    expect(JSON.stringify(f)).not.toContain(k.publicKey + "d");
    const key = await unlockKeyFile(f, "correct horse battery");
    const token = await signPayload(key, k.publicKey, "{}");
    expect(await verifyPayload(token)).toEqual({ publicKey: k.publicKey, json: "{}" });
    await expect(unlockKeyFile(f, "wrong password!!")).rejects.toThrow("パスワードが違います");
  });
  it("短いパスワードは使えない", async () => {
    await expect(createSchoolKey("short", ITER)).rejects.toThrow();
  });
});

describe("cards and passes", () => {
  it("カード → スマホのQR → 受付で確かめる", async () => {
    const s = await school();
    const payload = await issueCard(s.privateKey, info());
    const url = cardUrl("https://example.org/pass/", payload);
    const card = parseCardPayload(url)!;
    expect(card).not.toBeNull();
    const cert = (await verifyCert(s.pub, card.cert))!;
    expect(cert).toMatchObject({ year: 2026, grade: 3, class: 1, number: 8, slot: 2 });
    const key = await importCardKey(card);
    const token = await makePassToken(key, cert.b64, nowSec);
    expect(token.length).toBeLessThan(320);
    const scanned = await verifyScanned(s.pub, token);
    expect(scanned).toMatchObject({ kind: "app", ts: nowSec });
    // 紙のカードも学校の署名で確かめられる
    expect(await verifyScanned(s.pub, url)).toMatchObject({ kind: "card" });
  });

  it("バーコードリーダーで記号や大文字小文字が変わっても読める", async () => {
    const s = await school();
    // リーダーが US 配列、端末が日本語配列のときの打ち間違い
    const usOnJis = (t: string) => t.replace(/[_=:]/g, (c) => ({ _: "=", "=": "^", ":": "+" })[c]!);
    const swap = (t: string) => t.replace(/[A-Za-z]/g, (c) => (c === c.toUpperCase() ? c.toLowerCase() : c.toUpperCase()));
    let url = "";
    let token = "";
    while (!url.slice(30).includes("_") || !token.includes("_")) {
      const payload = await issueCard(s.privateKey, info());
      url = cardUrl("https://example.org/pass/", payload);
      const card = parseCardPayload(url)!;
      const cert = (await verifyCert(s.pub, card.cert))!;
      token = await makePassToken(await importCardKey(card), cert.b64, nowSec);
    }
    const read = async (t: string) => {
      for (const c of scanCandidates(t)) {
        const r = await verifyScanned(s.pub, c);
        if (r) return r.kind;
      }
      return null;
    };
    expect(await read(token)).toBe("app");
    expect(await read(usOnJis(token))).toBe("app");
    expect(await read(swap(token))).toBe("app");
    expect(await read(swap(usOnJis(token)) + "\r\n")).toBe("app");
    expect(await read(url)).toBe("card");
    expect(await read(usOnJis(url))).toBe("card");
    expect(await read(swap(usOnJis(url)))).toBe("card");
    // 中身を変えたものは、直しても通らない
    expect(await read(token.slice(0, 40) + (token[40] === "A" ? "B" : "A") + token.slice(41))).toBeNull();
    expect(scanCandidates("TLE1.ab=c.d=e.f")).toContain("TLE1.ab_c.d_e.f");
  });

  it("偽物・改ざんは通らない", async () => {
    const s = await school();
    const other = await school();
    const payload = await issueCard(other.privateKey, info());
    expect(await verifyCert(s.pub, parseCardPayload(payload)!.cert)).toBeNull();

    const good = parseCardPayload(await issueCard(s.privateKey, info()))!;
    const tampered = good.cert.slice();
    tampered[5] = 9; // 番号を書き換え
    expect(await verifyCert(s.pub, tampered)).toBeNull();

    // 時刻を書き換えたQR
    const cert = parseCert(good.cert)!;
    const token = await makePassToken(await importCardKey(good), cert.b64, nowSec);
    const parts = token.split(".");
    expect(await verifyScanned(s.pub, [parts[0], parts[1], String(nowSec + 600), parts[3]].join("."))).toBeNull();
    // 別のカードの鍵で署名したQR
    const good2 = parseCardPayload(await issueCard(s.privateKey, info({ slot: 3 })))!;
    const forged = await makePassToken(await importCardKey(good2), cert.b64, nowSec);
    expect(await verifyScanned(s.pub, forged)).toBeNull();
    expect(await verifyScanned(s.pub, "hello")).toBeNull();
  });

  it("保護者が多い家庭の追加のカード（保護者7〜12）も使える。13は使えない", async () => {
    const s = await school();
    for (const slot of [7, 12]) {
      const card = parseCardPayload(await issueCard(s.privateKey, info({ slot })))!;
      expect(await verifyCert(s.pub, card.cert)).toMatchObject({ slot });
    }
    const bad = parseCardPayload(await issueCard(s.privateKey, info({ slot: 13 })))!;
    expect(await verifyCert(s.pub, bad.cert)).toBeNull();
    expect(validateEvent(event({ maxPerChild: 12 }))).toBeNull();
    expect(validateEvent(event({ maxPerChild: 13 }))).not.toBeNull();
  });

  it("カードのIDは発行ごとに違う", async () => {
    const s = await school();
    const a = parseCardPayload(await issueCard(s.privateKey, info()))!;
    const b = parseCardPayload(await issueCard(s.privateKey, info()))!;
    expect(await certId(a.cert)).not.toBe(await certId(b.cert));
  });
});

describe("event config", () => {
  it("署名して読み戻せる", async () => {
    const s = await school();
    const e = event({ revoked: [{ year: 2026, grade: 3, class: 1, number: 8, slot: 0, before: nowSec }] });
    expect(validateEvent(e)).toBeNull();
    const token = await signPayload(s.privateKey, s.publicKey, eventToJson(e));
    const v = (await verifyPayload(token))!;
    expect(v.publicKey).toBe(s.publicKey);
    expect(eventFromJson(v.json)).toEqual(e);
    // 書き換えると通らない
    const parts = token.split(".");
    const body = new TextDecoder().decode(fromB64url(parts[2])).replace("授業参観", "運動会");
    expect(await verifyPayload([parts[0], parts[1], toB64url(new TextEncoder().encode(body)), parts[3]].join("."))).toBeNull();
    // 別の鍵の公開鍵に差し替えても通らない（受付では、登録した鍵と同じかも確かめる）
    const other = await school();
    expect(await verifyPayload([parts[0], other.publicKey, parts[2], parts[3]].join("."))).toBeNull();
  });
  it("確認番号", async () => {
    const a = await school();
    const b = await school();
    expect(await keyFingerprint(a.publicKey)).toMatch(/^[A-Z2-9]{4}-[A-Z2-9]{4}$/);
    expect(await keyFingerprint(a.publicKey)).toBe(await keyFingerprint(a.publicKey));
    expect(await keyFingerprint(a.publicKey)).not.toBe(await keyFingerprint(b.publicKey));
  });
  it("おかしな設定を見つける", () => {
    expect(validateEvent(event({ windows: [] }))).toMatch("時間帯");
    expect(validateEvent(event({ windows: [{ label: "x", open: "10:00", close: null, exit: "09:00", targets: [{ grade: null, class: null }] }] }))).toMatch("退場");
    expect(validateEvent(event({ maxPerChild: 0 }))).toMatch("人数");
    expect(validateEvent(event({ windows: [{ label: "x", open: "09:00", close: null, exit: "10:00", targets: [{ grade: 3, class: 5 }] }] }))).toMatch("組");
  });
});

describe("judge", () => {
  const base = { mode: "entry" as const, now: NOW, passId: "p1", method: "app" as const, qrTs: nowSec, records: [] as EntryRecord[] };
  const rec = (over: Partial<EntryRecord>): EntryRecord => ({
    id: Math.random().toString(36).slice(2),
    eventId: "ev0001",
    at: new Date(NOW.getTime() - 600e3).toISOString(),
    mode: "entry",
    year: 2026,
    grade: 3,
    class: 1,
    number: 8,
    slot: 1,
    passId: "p0",
    method: "app",
    level: "ok",
    qrTs: nowSec - 600,
    note: "",
    device: "正門",
    ...over,
  });

  it("対象の時間帯なら入場できる（組の指定を優先）", () => {
    const r = judge({ ...base, event: event(), card: info() });
    expect(r.level).toBe("ok");
    expect(r.window?.label).toBe("3年1組");
    expect(r.child).toBe("3年1組8番");
    expect(r.guardian).toBe("保護者2");
  });
  it("対象外・別の日・無効・期限切れ", () => {
    expect(judge({ ...base, event: event(), card: info({ grade: 5 }) }).head).toBe("この行事の対象ではありません");
    expect(judge({ ...base, event: event({ date: "2026-06-11" }), card: info() }).level).toBe("ng");
    const revoked = event({ revoked: [{ year: 2026, grade: 3, class: 1, number: 8, slot: 2, before: nowSec }] });
    expect(judge({ ...base, event: revoked, card: info() }).head).toBe("無効にしたカードです");
    // 無効にした後に発行したカードは使える
    expect(judge({ ...base, event: revoked, card: info({ issued: nowSec + 10 }) }).level).toBe("ok");
    // ほかの保護者は使える
    expect(judge({ ...base, event: revoked, card: info({ slot: 3 }) }).level).toBe("ok");
    expect(judge({ ...base, event: event(), card: info({ year: 2024 }) }).head).toBe("期限が切れたカードです");
    expect(judge({ ...base, event: event(), card: info({ year: 2027 }) }).head).toBe("まだ使えないカードです");
  });
  it("QRの時刻が古いと入れない", () => {
    expect(judge({ ...base, qrTs: nowSec - 300, event: event(), card: info() }).head).toBe("QRの時刻が合いません");
    expect(judge({ ...base, qrTs: nowSec - 60, event: event(), card: info() }).level).toBe("ok");
    // 紙のカードは時刻なし
    const r = judge({ ...base, method: "card", qrTs: null, event: event(), card: info() });
    expect(r.level).toBe("ok");
    expect(r.messages.join()).toContain("紙の登録カード");
  });
  it("時間の前後", () => {
    const early = new Date("2026-06-09T23:30:00Z"); // 8:30
    expect(judge({ ...base, now: early, qrTs: Math.floor(early.getTime() / 1000), event: event(), card: info() }).messages.join()).toContain("09:45 から");
    const after = new Date("2026-06-10T03:30:00Z"); // 12:30
    expect(judge({ ...base, now: after, qrTs: Math.floor(after.getTime() / 1000), event: event(), card: info() }).level).toBe("ng");
    const late = new Date("2026-06-10T01:45:00Z"); // 10:45 低学年は10:30まで
    const r = judge({ ...base, now: late, qrTs: Math.floor(late.getTime() / 1000), event: event(), card: info({ grade: 1 }) });
    expect(r.level).toBe("warn");
    expect(r.messages.join()).toContain("10:30 まで");
  });
  it("入場済み・同じQR・人数の上限・再入場", () => {
    const inside = judge({ ...base, event: event(), card: info(), records: [rec({ passId: "p1" })] });
    expect(inside.head).toBe("すでに入場しています");
    const same = judge({ ...base, event: event(), card: info(), records: [rec({ passId: "p1", qrTs: nowSec })] });
    expect(same.duplicate).toBe(true);
    expect(same.recordable).toBe(false);
    const full = judge({ ...base, event: event(), card: info(), records: [rec({ passId: "a" }), rec({ passId: "b" })] });
    expect(full.level).toBe("warn");
    expect(full.messages.join()).toContain("2人入場");
    const otherChild = judge({ ...base, event: event(), card: info(), records: [rec({ passId: "a", number: 9 }), rec({ passId: "b", number: 9 })] });
    expect(otherChild.level).toBe("ok");
    const reentry = judge({ ...base, event: event(), card: info(), records: [rec({ passId: "p1" }), rec({ passId: "p1", mode: "exit" })] });
    expect(reentry.messages.join()).toContain("再入場");
    expect(judge({ ...base, event: event({ allowReentry: true }), card: info(), records: [rec({ passId: "p1" }), rec({ passId: "p1", mode: "exit" })] }).level).toBe("ok");
  });
  it("退場", () => {
    expect(judge({ ...base, mode: "exit", event: event(), card: info(), records: [rec({ passId: "p1" })] }).level).toBe("ok");
    expect(judge({ ...base, mode: "exit", event: event(), card: info() }).level).toBe("warn");
  });
  it("前年度のカードは4月末まで、学年を1つ上げて使える", () => {
    const april = new Date("2026-04-20T01:00:00Z");
    const ts = Math.floor(april.getTime() / 1000);
    const e = event({ date: "2026-04-20" });
    const r = judge({ ...base, now: april, qrTs: ts, event: e, card: info({ year: 2025, grade: 2 }) });
    expect(r.level).toBe("warn");
    expect(r.child).toContain("3年");
    expect(r.window?.label).toBe("3年");
    expect(judge({ ...base, now: april, qrTs: ts, event: e, card: info({ year: 2025, grade: 6 }) }).head).toBe("卒業した学年のカードです");
    expect(judge({ ...base, event: event(), card: info({ year: 2025 }) }).head).toBe("期限が切れたカードです");
  });
  it("手動の記録は確認が必要", () => {
    const r = judge({ ...base, method: "manual", qrTs: null, passId: "manual-x", event: event(), card: info({ slot: 0, issued: 0 }) });
    expect(r.level).toBe("warn");
    expect(r.recordable).toBe(true);
  });
});

describe("csv", () => {
  it("書き出して読み戻せる", () => {
    const r: EntryRecord = {
      id: "r1",
      eventId: "ev0001",
      at: NOW.toISOString(),
      mode: "entry",
      year: 2026,
      grade: 3,
      class: 1,
      number: 8,
      slot: 2,
      passId: "abc",
      method: "app",
      level: "warn",
      qrTs: nowSec,
      note: "メモ, \"引用\"\n改行",
      device: "=正門",
    };
    const csv = recordsToCsv([r, { ...r, id: "r2", slot: 0, method: "manual", qrTs: null }]);
    expect(csv).toContain("'=正門");
    const back = csvToRecords(csv);
    expect(back[0]).toEqual(r);
    expect(back[1].slot).toBe(0);
    expect(back[1].qrTs).toBeNull();
    expect(() => csvToRecords("a,b\n1,2")).toThrow();
  });
});
