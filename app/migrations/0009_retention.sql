-- データの保持（設計書 10章）：学校が決める設定
CREATE TABLE settings (
  key TEXT PRIMARY KEY,
  value TEXT NOT NULL
);
-- 入校記録を、年度末から何年残すか（初期値 1年）
INSERT INTO settings (key, value) VALUES ('entry_retention_years', '1');
