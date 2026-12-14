-- プッシュ通知（設計書 12.6）。宛先は家族枠ごとの端末の通知用IDだけで、個人情報は保存しない

CREATE TABLE push_subscriptions (
  slot_id TEXT PRIMARY KEY REFERENCES guardian_slots(id),
  endpoint TEXT NOT NULL,
  p256dh TEXT NOT NULL,
  auth TEXT NOT NULL,
  created_at TEXT NOT NULL,
  last_sent_at TEXT
);

-- 送る予定の通知（定期処理が少しずつ送る）
CREATE TABLE push_queue (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  slot_id TEXT NOT NULL,
  kind TEXT NOT NULL,
  message TEXT NOT NULL,
  attempts INTEGER NOT NULL DEFAULT 0,
  created_at TEXT NOT NULL
);

-- 同じ日に同じ通知を2回作らないための記録
CREATE TABLE push_runs (
  kind TEXT NOT NULL,
  run_date TEXT NOT NULL,
  devices INTEGER NOT NULL DEFAULT 0,
  created_at TEXT NOT NULL,
  PRIMARY KEY (kind, run_date)
);

-- 通知の時刻（時）と、締切の何日前に知らせるか
ALTER TABLE procedures ADD COLUMN notify_hour INTEGER NOT NULL DEFAULT 15;
ALTER TABLE procedures ADD COLUMN reminder_days TEXT NOT NULL DEFAULT '7,2';
