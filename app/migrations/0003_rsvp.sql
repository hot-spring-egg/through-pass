-- 事前申込（設計書 4.1・4.5・5章の6）

ALTER TABLE events ADD COLUMN requires_rsvp INTEGER NOT NULL DEFAULT 0;
ALTER TABLE events ADD COLUMN rsvp_deadline TEXT;            -- 申込の締切（日本時間 YYYY-MM-DDTHH:MM）

-- 申込は家族ごとに1件（家族のどのスマホからでも変更できる）
CREATE TABLE rsvps (
  event_id TEXT NOT NULL REFERENCES events(id),
  family_id TEXT NOT NULL REFERENCES families(id),
  attending INTEGER NOT NULL,                                -- 1 参加する / 0 参加しない
  people INTEGER,                                            -- 参加する人数（参加しないときは NULL）
  updated_at TEXT NOT NULL,
  updated_by_slot TEXT,
  PRIMARY KEY (event_id, family_id)
);
