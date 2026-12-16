-- オフライン受付（設計書 6章）
-- 受付端末で記録して、通信できるようになってから送った入退校の記録
ALTER TABLE entries ADD COLUMN offline INTEGER NOT NULL DEFAULT 0;

-- 送られた記録のID（同じ記録を二度送っても、1回だけ反映する）
CREATE TABLE offline_records (
  client_id TEXT PRIMARY KEY,
  event_id TEXT NOT NULL,
  staff_id TEXT,
  synced_at TEXT NOT NULL
);
