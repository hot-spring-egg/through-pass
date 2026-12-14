-- through-pass 初期スキーマ
-- 個人情報（氏名・顔写真・メールアドレス・電話番号・続柄）は保存しない。

-- 家族（ランダムID）
CREATE TABLE families (
  id TEXT PRIMARY KEY,
  needs_check INTEGER NOT NULL DEFAULT 0,      -- 受付で要確認（理由は保存しない）
  created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now'))
);

-- 児童ラベル（年度ごと）
CREATE TABLE children (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  family_id TEXT NOT NULL REFERENCES families(id),
  school_year INTEGER NOT NULL,
  grade INTEGER NOT NULL CHECK (grade BETWEEN 1 AND 6),
  class TEXT NOT NULL,
  number INTEGER NOT NULL,
  UNIQUE (school_year, grade, class, number)
);
CREATE INDEX idx_children_family ON children(family_id, school_year);

-- 家族枠（1家族6枠）
CREATE TABLE guardian_slots (
  id TEXT PRIMARY KEY,
  family_id TEXT NOT NULL REFERENCES families(id),
  slot_no INTEGER NOT NULL,
  public_key TEXT,                              -- 端末の公開鍵（JWK）。未登録の間は NULL
  status TEXT NOT NULL DEFAULT 'unregistered' CHECK (status IN ('unregistered', 'active', 'disabled')),
  registered_at TEXT,
  UNIQUE (family_id, slot_no)
);

-- 登録コード（ハッシュのみ）
CREATE TABLE invite_codes (
  code_hash TEXT PRIMARY KEY,
  slot_id TEXT NOT NULL REFERENCES guardian_slots(id),
  expires_at TEXT NOT NULL,
  used_at TEXT
);
CREATE INDEX idx_invite_codes_slot ON invite_codes(slot_id);

-- 行事
CREATE TABLE events (
  id TEXT PRIMARY KEY,
  name TEXT NOT NULL,
  category TEXT NOT NULL,
  date TEXT NOT NULL,                           -- YYYY-MM-DD（日本時間）
  max_per_family INTEGER,                       -- NULL なら無制限
  allow_reentry INTEGER NOT NULL DEFAULT 1,
  exit_check INTEGER NOT NULL DEFAULT 0,
  status TEXT NOT NULL DEFAULT 'draft' CHECK (status IN ('draft', 'published', 'closed')),
  created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now'))
);
CREATE INDEX idx_events_date ON events(date);

-- 時間枠（学年・学級ごとの入場時間／退場時間）
CREATE TABLE event_time_slots (
  id TEXT PRIMARY KEY,
  event_id TEXT NOT NULL REFERENCES events(id) ON DELETE CASCADE,
  label TEXT NOT NULL,
  entry_open TEXT NOT NULL,                     -- HH:MM
  entry_close TEXT,                             -- HH:MM（NULL なら退場時刻まで受付）
  exit_time TEXT NOT NULL                       -- HH:MM
);

-- 時間枠の対象（grade が NULL なら全校、class が NULL なら学年全体）
CREATE TABLE event_slot_targets (
  time_slot_id TEXT NOT NULL REFERENCES event_time_slots(id) ON DELETE CASCADE,
  grade INTEGER,
  class TEXT
);
CREATE INDEX idx_event_slot_targets ON event_slot_targets(time_slot_id);

-- 入退校記録
CREATE TABLE entries (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  event_id TEXT NOT NULL REFERENCES events(id),
  slot_id TEXT NOT NULL REFERENCES guardian_slots(id),
  family_id TEXT NOT NULL REFERENCES families(id),
  entered_at TEXT NOT NULL,
  exited_at TEXT,
  override INTEGER NOT NULL DEFAULT 0,          -- 職員の判断で許可した
  staff_id TEXT
);
CREATE INDEX idx_entries_event_slot ON entries(event_id, slot_id);
CREATE INDEX idx_entries_event_family ON entries(event_id, family_id);

-- 職員の判断待ち（⚠ の結果）
CREATE TABLE scan_pending (
  id TEXT PRIMARY KEY,
  event_id TEXT NOT NULL,
  slot_id TEXT NOT NULL,
  family_id TEXT NOT NULL,
  mode TEXT NOT NULL,
  staff_id TEXT NOT NULL,
  expires_at TEXT NOT NULL
);

-- 職員アカウント（個人名は保存しない。役割名・端末名だけ）
CREATE TABLE staff (
  id TEXT PRIMARY KEY,
  label TEXT NOT NULL UNIQUE,
  role TEXT NOT NULL CHECK (role IN ('sysadmin', 'admin', 'reception')),
  status TEXT NOT NULL DEFAULT 'active' CHECK (status IN ('active', 'suspended')),
  created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now'))
);

-- パスキー
CREATE TABLE staff_credentials (
  id TEXT PRIMARY KEY,                          -- credential ID（base64url）
  staff_id TEXT NOT NULL REFERENCES staff(id),
  public_key TEXT NOT NULL,                     -- base64url
  counter INTEGER NOT NULL DEFAULT 0,
  transports TEXT,
  created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now')),
  last_used_at TEXT
);
CREATE INDEX idx_staff_credentials_staff ON staff_credentials(staff_id);

-- 職員の招待（10分・1回限り）
CREATE TABLE staff_invites (
  token_hash TEXT PRIMARY KEY,
  role TEXT NOT NULL,
  label TEXT NOT NULL,
  created_by TEXT,
  expires_at TEXT NOT NULL,
  used_at TEXT
);

-- WebAuthn のチャレンジ
CREATE TABLE webauthn_challenges (
  id TEXT PRIMARY KEY,
  challenge TEXT NOT NULL,
  purpose TEXT NOT NULL,
  data TEXT,
  expires_at TEXT NOT NULL
);

-- 職員のセッション
CREATE TABLE sessions (
  id_hash TEXT PRIMARY KEY,
  staff_id TEXT NOT NULL REFERENCES staff(id),
  created_at TEXT NOT NULL,
  last_seen_at TEXT NOT NULL,
  authenticated_at TEXT NOT NULL
);

-- 操作ログ
CREATE TABLE audit_log (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now')),
  staff_id TEXT,
  staff_label TEXT,
  action TEXT NOT NULL,
  detail TEXT
);
