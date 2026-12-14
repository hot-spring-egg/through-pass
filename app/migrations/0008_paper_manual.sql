-- 例外運用（設計書 9章）：紙のQRと、職員による手動の記録

-- 入退校記録の方法：app（保護者のスマホ）／paper（紙のQR）／manual（職員が手動で記録）
ALTER TABLE entries ADD COLUMN method TEXT NOT NULL DEFAULT 'app';

-- 紙のQR（行事1つ・家族枠1つ。入場は1回だけ）。QRの中の秘密の値はハッシュだけを保存する
CREATE TABLE paper_passes (
  id TEXT PRIMARY KEY,
  event_id TEXT NOT NULL REFERENCES events(id),
  slot_id TEXT NOT NULL REFERENCES guardian_slots(id),
  family_id TEXT NOT NULL REFERENCES families(id),
  secret_hash TEXT NOT NULL,
  created_at TEXT NOT NULL,
  created_by TEXT,
  used_at TEXT
);
CREATE INDEX idx_paper_passes_event ON paper_passes(event_id);

-- ⚠ の判断待ちが紙のQRのときの印
ALTER TABLE scan_pending ADD COLUMN paper_id TEXT;
