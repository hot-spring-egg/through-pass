-- 職員のログインの保護（設計書 12.2）

-- 受付アカウントを、行事のある日だけ使えるようにする
ALTER TABLE staff ADD COLUMN event_days_only INTEGER NOT NULL DEFAULT 0;
ALTER TABLE staff_invites ADD COLUMN event_days_only INTEGER NOT NULL DEFAULT 0;

-- ログインに使った端末（端末に置いたランダムな値のハッシュだけ。端末の情報は保存しない）
CREATE TABLE staff_devices (
  staff_id TEXT NOT NULL,
  device_hash TEXT NOT NULL,
  first_seen TEXT NOT NULL,
  last_seen TEXT NOT NULL,
  PRIMARY KEY (staff_id, device_hash)
);

-- 管理者の画面に出すお知らせ（新しい端末からのログイン、ログインの失敗）
CREATE TABLE security_alerts (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now')),
  kind TEXT NOT NULL,             -- new_device / login_failed / login_unknown
  staff_id TEXT,
  staff_label TEXT,
  count INTEGER NOT NULL DEFAULT 1,
  last_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now')),
  ack_by TEXT,
  ack_at TEXT
);
CREATE INDEX idx_security_alerts_open ON security_alerts(ack_at);
