import { describe, expect, it } from "vitest";
import {
  ECDSA_PARAMS,
  formatPassToken,
  isPublicP256Jwk,
  parsePassToken,
  passMessage,
  signMessage,
  verifyMessage,
} from "../src/shared/token";
import { schoolYearOf, jstNow, retentionCutoff } from "../src/shared/time";

describe("pass token", () => {
  it("署名して、検証できる", async () => {
    const pair = (await crypto.subtle.generateKey(ECDSA_PARAMS, false, ["sign", "verify"])) as CryptoKeyPair;
    const pub = await crypto.subtle.exportKey("jwk", pair.publicKey);
    const slotId = "s_abcdefghijkmnpqr";
    const eventId = "e_abcdefghijkmnpqr";
    const ts = 1812345678;
    const sig = await signMessage(pair.privateKey, passMessage(slotId, eventId, ts));
    const raw = formatPassToken({ slotId, eventId, ts, sig });
    const parsed = parsePassToken(raw);
    expect(parsed).toEqual({ slotId, eventId, ts, sig });
    expect(await verifyMessage(pub, passMessage(slotId, eventId, ts), sig)).toBe(true);
    expect(await verifyMessage(pub, passMessage(slotId, eventId, ts + 1), sig)).toBe(false);
    expect(isPublicP256Jwk(pub)).toBe(true);
  });

  it("形式が違うものは受け付けない", () => {
    expect(parsePassToken("https://example.com")).toBeNull();
    expect(parsePassToken("TP1.s_x.e_y.1.abc")).toBeNull();
  });

  it("秘密鍵入りのJWKは拒否する", () => {
    expect(isPublicP256Jwk({ kty: "EC", crv: "P-256", x: "a", y: "b", d: "c" })).toBe(false);
  });
});

describe("time", () => {
  it("年度は4月始まり", () => {
    expect(schoolYearOf("2027-03-31")).toBe(2026);
    expect(schoolYearOf("2027-04-01")).toBe(2027);
  });
  it("日本時間に変換する", () => {
    expect(jstNow(new Date("2027-04-01T15:30:00Z"))).toEqual({ date: "2027-04-02", minutes: 30, hhmm: "00:30" });
  });
});

describe("retention", () => {
  it("年度末から N 年たった年度の記録が対象", () => {
    // 2026年度の途中：1年 → 2025-04-01 より前（2024年度以前）
    expect(retentionCutoff("2026-12-14", 1)).toBe("2025-04-01");
    // 2025年度の記録（年度末 2026-03-31）は、1年後の 2027-03-31 まで残り、2027-04-01 から対象
    expect(retentionCutoff("2027-03-31", 1)).toBe("2025-04-01");
    expect(retentionCutoff("2027-04-01", 1)).toBe("2026-04-01");
    expect(retentionCutoff("2027-04-01", 3)).toBe("2024-04-01");
  });
});
