import { judge, type EntryRecord, type EventInfo, type JudgeResult, type Rsvp, type TimeSlot } from "./judge";
import type { ChildLabel } from "./labels";
import { jstNow } from "./time";
import { sha256Hex } from "./b64";
import { TOKEN_MAX_AGE_SEC, parsePaperToken, parsePassToken, passMessage, verifyMessage, type PaperToken } from "./token";

// オフライン受付（設計書 6章）
// 受付端末は行事の前に「判定用データ」を取り込み、通信できないときは端末の中で判定する。
// 記録は端末に保存し、通信できるようになったら送る。入校済みかどうかは、取り込んだ時点の記録と端末の記録だけで判定する。

/** 家族枠（公開鍵つき。登録済みの枠だけ） */
export type OfflineSlot = {
  id: string;
  familyId: string;
  slotNo: number;
  status: "active" | "disabled";
  publicKey: JsonWebKey;
};

export type OfflineFamily = {
  id: string;
  needsCheck: boolean;
  children: ChildLabel[];
  rsvp: Rsvp;
  entries: EntryRecord[];
};

/** 紙のQR（秘密の値のハッシュだけ） */
export type OfflinePaper = {
  id: string;
  hash: string;
  slotId: string;
  familyId: string;
  slotNo: number;
  disabled: boolean;
  used: boolean;
};

/** 判定用データ（行事1つ分）。児童の番号・家族枠のID・公開鍵だけで、個人情報は含まない */
export type OfflinePackage = {
  eventId: string;
  name: string;
  exitCheck: boolean;
  event: EventInfo;
  timeSlots: TimeSlot[];
  slots: OfflineSlot[];
  families: OfflineFamily[];
  papers: OfflinePaper[];
  /** 作成した時刻（サーバーの時計、秒） */
  serverTime: number;
};

/** 端末で記録した入退校（あとでサーバーに送る） */
export type OfflineRecord = {
  clientId: string;
  eventId: string;
  slotId: string;
  familyId: string;
  mode: "entry" | "exit";
  /** 読み取った時刻（ISO） */
  at: string;
  /** 職員の判断で許可した */
  override: boolean;
  /** 読み取ったQR（サーバーで署名を確かめ直す） */
  token: string;
};

export type OfflineScan = JudgeResult & {
  slotNo: number | null;
  slotId: string | null;
  familyId: string | null;
  paper?: boolean;
};

/** 取り込んだ時点の記録に、端末の記録を時刻順に重ねる */
export function applyRecords(entries: EntryRecord[], records: OfflineRecord[]): EntryRecord[] {
  const out = entries.map((e) => ({ ...e }));
  for (const r of [...records].sort((a, b) => a.at.localeCompare(b.at))) {
    if (r.mode === "entry") {
      for (const e of out) if (e.slotId === r.slotId && e.exitedAt === null) e.exitedAt = r.at;
      out.push({ slotId: r.slotId, enteredAt: r.at, exitedAt: null });
    } else {
      const open = out.filter((e) => e.slotId === r.slotId && e.exitedAt === null).pop();
      if (open) open.exitedAt = r.at;
    }
  }
  return out;
}

function ng(code: string, message: string): OfflineScan {
  return { level: "ng", codes: [code], messages: [message], children: [], windows: [], slotNo: null, slotId: null, familyId: null };
}

/** 端末の中で判定する（サーバーの /api/scan と同じ順序。8 は端末の記録まで） */
export async function judgeOffline(
  pkg: OfflinePackage,
  raw: string,
  mode: "entry" | "exit",
  nowSec: number,
  records: OfflineRecord[],
): Promise<OfflineScan> {
  const paperToken = parsePaperToken(raw);
  if (paperToken) return judgePaperOffline(pkg, raw, paperToken, mode, nowSec, records);
  const token = parsePassToken(raw);
  if (!token) return ng("invalid", "無効なQRです");
  if (token.eventId !== pkg.eventId) return ng("other_event", "別の行事のQRです");
  // 1. 署名（取り込んだ公開鍵で確かめる。データにない枠は、登録されていないか対象外）
  const slot = pkg.slots.find((s) => s.id === token.slotId);
  if (!slot || !(await verifyMessage(slot.publicKey, passMessage(token.slotId, token.eventId, token.ts), token.sig))) {
    return ng("invalid", "無効なQRです");
  }
  // 2. 有効期間
  if (Math.abs(nowSec - token.ts) > TOKEN_MAX_AGE_SEC) return ng("expired", "QRの期限が切れています。画面を更新してもらってください");

  const family = pkg.families.find((f) => f.id === slot.familyId);
  if (!family) return ng("not_target", "本日の対象外です");
  const now = jstNow(new Date(nowSec * 1000));
  const result = judge({
    mode,
    today: now.date,
    nowMinutes: now.minutes,
    slotId: slot.id,
    slotStatus: slot.status,
    needsCheck: family.needsCheck,
    event: pkg.event,
    timeSlots: pkg.timeSlots,
    children: family.children,
    familyEntries: applyRecords(
      family.entries,
      records.filter((r) => r.eventId === pkg.eventId && r.familyId === family.id),
    ),
    rsvp: family.rsvp,
  });
  return { ...result, slotNo: family.needsCheck ? null : slot.slotNo, slotId: slot.id, familyId: family.id };
}

/** 紙のQRを端末の中で判定する。入場は、取り込んだ時点で未使用で、この端末でもまだ記録していないときだけ */
async function judgePaperOffline(
  pkg: OfflinePackage,
  raw: string,
  t: PaperToken,
  mode: "entry" | "exit",
  nowSec: number,
  records: OfflineRecord[],
): Promise<OfflineScan> {
  const paper = pkg.papers?.find((p) => p.id === t.paperId);
  if (!paper || (await sha256Hex(t.secret)) !== paper.hash) return ng("invalid", "無効なQRです");
  const usedHere = records.some((r) => r.token === raw && r.mode === "entry");
  if (mode === "entry" && (paper.used || usedHere)) return ng("paper_used", "この紙のQRは使用済みです（入場は1回だけです）");
  const family = pkg.families.find((f) => f.id === paper.familyId);
  if (!family) return ng("not_target", "本日の対象外です");
  const now = jstNow(new Date(nowSec * 1000));
  const result = judge({
    mode,
    today: now.date,
    nowMinutes: now.minutes,
    slotId: paper.slotId,
    slotStatus: paper.disabled ? "disabled" : "active",
    needsCheck: family.needsCheck,
    event: pkg.event,
    timeSlots: pkg.timeSlots,
    children: family.children,
    familyEntries: applyRecords(
      family.entries,
      records.filter((r) => r.eventId === pkg.eventId && r.familyId === family.id),
    ),
    rsvp: family.rsvp,
  });
  return { ...result, slotNo: family.needsCheck ? null : paper.slotNo, slotId: paper.slotId, familyId: family.id, paper: true };
}

/** 送るときの確認：QRの発行時刻と記録の時刻の差（秒）の上限。端末の時計のずれも見込む */
export const SYNC_MAX_SKEW_SEC = TOKEN_MAX_AGE_SEC + 120;
/** 1回に送る記録の数 */
export const SYNC_BATCH = 50;
