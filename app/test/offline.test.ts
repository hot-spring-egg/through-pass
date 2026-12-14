import { describe, expect, it } from "vitest";
import { applyRecords, judgeOffline, type OfflinePackage, type OfflineRecord } from "../src/shared/offline";
import { ECDSA_PARAMS, formatPaperToken, formatPassToken, passMessage, signMessage } from "../src/shared/token";
import { sha256Hex } from "../src/shared/b64";

const EVENT = "e_abcdefghijkmnpqr";
const SLOT1 = "s_aaaaaaaaaaaaaaaa";
const SLOT2 = "s_bbbbbbbbbbbbbbbb";
const FAMILY = "f_family1";
// 2026-06-10 10:00 JST
const NOW = Date.UTC(2026, 5, 10, 1, 0, 0) / 1000;

async function keys() {
  const pair = (await crypto.subtle.generateKey(ECDSA_PARAMS, false, ["sign", "verify"])) as CryptoKeyPair;
  const jwk = await crypto.subtle.exportKey("jwk", pair.publicKey);
  return { priv: pair.privateKey, pub: { kty: jwk.kty, crv: jwk.crv, x: jwk.x, y: jwk.y } as JsonWebKey };
}

async function token(priv: CryptoKey, slotId: string, ts = NOW, eventId = EVENT) {
  return formatPassToken({ slotId, eventId, ts, sig: await signMessage(priv, passMessage(slotId, eventId, ts)) });
}

function pkg(pub1: JsonWebKey, pub2: JsonWebKey, over: Partial<OfflinePackage> = {}): OfflinePackage {
  return {
    eventId: EVENT,
    name: "運動会",
    exitCheck: true,
    event: { date: "2026-06-10", status: "published", maxPerFamily: null, allowReentry: true, requiresRsvp: false },
    timeSlots: [{ id: "t1", label: "全校", entryOpen: "08:30", entryClose: null, exitTime: "12:00", targets: [{ grade: null, class: null }] }],
    slots: [
      { id: SLOT1, familyId: FAMILY, slotNo: 1, status: "active", publicKey: pub1 },
      { id: SLOT2, familyId: FAMILY, slotNo: 2, status: "disabled", publicKey: pub2 },
    ],
    families: [{ id: FAMILY, needsCheck: false, children: [{ grade: 3, class: "2", number: 15 }], rsvp: null, entries: [] }],
    papers: [],
    serverTime: NOW,
    ...over,
  };
}

const rec = (mode: "entry" | "exit", at: string, slotId = SLOT1): OfflineRecord => ({
  clientId: `r_${at}`,
  eventId: EVENT,
  slotId,
  familyId: FAMILY,
  mode,
  at,
  override: false,
  token: "",
});

describe("offline reception", () => {
  it("取り込んだ公開鍵で署名を確かめて、端末の中で判定する", async () => {
    const k1 = await keys();
    const k2 = await keys();
    const p = pkg(k1.pub, k2.pub);
    const r = await judgeOffline(p, await token(k1.priv, SLOT1), "entry", NOW, []);
    expect(r.level).toBe("ok");
    expect(r.children).toEqual(["3年2組 15番"]);
    expect(r.slotNo).toBe(1);
    expect(r.familyId).toBe(FAMILY);
  });

  it("署名が違う・期限切れ・別の行事・無効な枠は入校不可", async () => {
    const k1 = await keys();
    const k2 = await keys();
    const p = pkg(k1.pub, k2.pub);
    expect((await judgeOffline(p, await token(k2.priv, SLOT1), "entry", NOW, [])).codes).toEqual(["invalid"]);
    expect((await judgeOffline(p, await token(k1.priv, SLOT1, NOW - 120), "entry", NOW, [])).codes).toEqual(["expired"]);
    expect((await judgeOffline(p, await token(k1.priv, SLOT1, NOW, "e_zzzzzzzzzzzzzzzz"), "entry", NOW, [])).codes).toEqual(["other_event"]);
    expect((await judgeOffline(p, await token(k2.priv, SLOT2), "entry", NOW, [])).codes).toEqual(["slot_inactive"]);
    expect((await judgeOffline(p, "not a token", "entry", NOW, [])).codes).toEqual(["invalid"]);
  });

  it("入校済みは、取り込んだ記録と端末の記録で判定する", async () => {
    const k1 = await keys();
    const k2 = await keys();
    const t = await token(k1.priv, SLOT1);
    // 取り込んだ時点で入場中
    const p = pkg(k1.pub, k2.pub);
    p.families[0].entries = [{ slotId: SLOT1, enteredAt: "2026-06-10T00:30:00.000Z", exitedAt: null }];
    const r1 = await judgeOffline(p, t, "entry", NOW, []);
    expect(r1.level).toBe("warn");
    expect(r1.codes).toContain("already_in");
    // 端末で退場を記録した後は再入場
    const r2 = await judgeOffline(p, t, "entry", NOW, [rec("exit", "2026-06-10T00:45:00.000Z")]);
    expect(r2.level).toBe("ok");
    expect(r2.codes).toEqual(["reentry"]);
    // 端末で入場を記録した後の退場
    const p2 = pkg(k1.pub, k2.pub);
    expect((await judgeOffline(p2, t, "exit", NOW, [])).codes).toEqual(["no_entry"]);
    expect((await judgeOffline(p2, t, "exit", NOW, [rec("entry", "2026-06-10T00:50:00.000Z")])).level).toBe("ok");
  });

  it("要確認の家族は番号を出さない", async () => {
    const k1 = await keys();
    const k2 = await keys();
    const p = pkg(k1.pub, k2.pub);
    p.families[0].needsCheck = true;
    const r = await judgeOffline(p, await token(k1.priv, SLOT1), "entry", NOW, []);
    expect(r.level).toBe("warn");
    expect(r.children).toEqual([]);
    expect(r.slotNo).toBeNull();
  });

  it("紙のQRは、ハッシュを確かめて入場は1回だけ", async () => {
    const k1 = await keys();
    const k2 = await keys();
    const secret = "abcdefghijklmnopqrstuvwxyz012345";
    const raw = formatPaperToken({ paperId: "pp_aaaaaaaaaaaaaaaa", secret });
    const p = pkg(k1.pub, k2.pub, {
      papers: [{ id: "pp_aaaaaaaaaaaaaaaa", hash: await sha256Hex(secret), slotId: "s_cccccccccccccccc", familyId: FAMILY, slotNo: 3, disabled: false, used: false }],
    });
    const r = await judgeOffline(p, raw, "entry", NOW, []);
    expect(r.level).toBe("ok");
    expect(r.paper).toBe(true);
    expect(r.slotNo).toBe(3);
    // 秘密の値が違う
    expect((await judgeOffline(p, formatPaperToken({ paperId: "pp_aaaaaaaaaaaaaaaa", secret: "x".repeat(32) }), "entry", NOW, [])).codes).toEqual(["invalid"]);
    // この端末で入場を記録した後は使用済み。退場はできる
    const done = { ...rec("entry", "2026-06-10T00:55:00.000Z", "s_cccccccccccccccc"), token: raw };
    expect((await judgeOffline(p, raw, "entry", NOW, [done])).codes).toEqual(["paper_used"]);
    expect((await judgeOffline(p, raw, "exit", NOW, [done])).level).toBe("ok");
    // 取り込んだ時点で使用済み
    p.papers[0].used = true;
    expect((await judgeOffline(p, raw, "entry", NOW, [])).codes).toEqual(["paper_used"]);
  });

  it("時刻順に記録を重ねる（入場で前の入場を閉じる）", () => {
    const out = applyRecords(
      [{ slotId: SLOT1, enteredAt: "2026-06-10T00:00:00.000Z", exitedAt: null }],
      [rec("exit", "2026-06-10T00:20:00.000Z"), rec("entry", "2026-06-10T00:10:00.000Z"), rec("entry", "2026-06-10T00:30:00.000Z", SLOT2)],
    );
    expect(out).toEqual([
      { slotId: SLOT1, enteredAt: "2026-06-10T00:00:00.000Z", exitedAt: "2026-06-10T00:10:00.000Z" },
      { slotId: SLOT1, enteredAt: "2026-06-10T00:10:00.000Z", exitedAt: "2026-06-10T00:20:00.000Z" },
      { slotId: SLOT2, enteredAt: "2026-06-10T00:30:00.000Z", exitedAt: null },
    ]);
  });
});
