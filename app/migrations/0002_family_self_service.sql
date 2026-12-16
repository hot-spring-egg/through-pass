-- 保護者による家族の追加・機種変更の引き継ぎ・兄弟姉妹の結びつけ（設計書 3章・12.4・12.5）

-- 登録済みの保護者がスマホに表示する一回限りのトークン
CREATE TABLE parent_tokens (
  token_hash TEXT PRIMARY KEY,
  kind TEXT NOT NULL CHECK (kind IN ('invite', 'transfer')),
  family_id TEXT NOT NULL,
  slot_id TEXT NOT NULL,            -- invite: 登録先の空き枠 / transfer: 引き継ぐ枠
  created_by_slot TEXT NOT NULL,
  expires_at TEXT NOT NULL,
  new_public_key TEXT,              -- transfer: 新しいスマホの公開鍵（承認待ち）
  status TEXT NOT NULL DEFAULT 'open' CHECK (status IN ('open', 'requested', 'done', 'cancelled'))
);
CREATE INDEX idx_parent_tokens_slot ON parent_tokens(slot_id);

-- 機種変更の引き継ぎ日時（30日に1回まで）
ALTER TABLE guardian_slots ADD COLUMN transferred_at TEXT;

-- 兄弟姉妹の結びつけの記録（学校が解除するときに使う）
CREATE TABLE family_links (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  into_family_id TEXT NOT NULL,
  absorbed_family_id TEXT NOT NULL,
  child_ids TEXT NOT NULL,          -- 移した children.id の JSON 配列
  moved_slot_ids TEXT NOT NULL,     -- 移した登録済みの家族枠の JSON 配列
  linked_at TEXT NOT NULL,
  linked_by_slot TEXT NOT NULL,
  unlinked_at TEXT
);
CREATE INDEX idx_family_links_into ON family_links(into_family_id);
