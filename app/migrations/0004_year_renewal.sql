-- 年度更新（設計書 12.3）と年度初めの手続き（12.6）

-- 登録コードを発行した日時（年度更新のとき、前年度の未使用のコードを失効させるのに使う。NULL は最初の取込分）
ALTER TABLE invite_codes ADD COLUMN issued_at TEXT;

-- 前年度の同じ児童（進級でつながる。兄弟姉妹の結びつけの取り消しで、年度をまたいで児童をたどるのに使う）
ALTER TABLE children ADD COLUMN prev_child_id INTEGER;

-- 年度更新の記録（1年度に1回）
CREATE TABLE renewals (
  to_year INTEGER PRIMARY KEY,
  from_year INTEGER NOT NULL,
  effective_date TEXT NOT NULL,                 -- 反映日（4月1日）。この日に終了する家族の枠を無効にする
  applied_at TEXT NOT NULL,
  applied_by TEXT,
  new_family_ids TEXT NOT NULL,                 -- 新しく作った家族ID（JSON。取り消しに使う）
  counts TEXT NOT NULL,                         -- 件数（JSON）
  status TEXT NOT NULL DEFAULT 'applied' CHECK (status IN ('applied', 'finalized', 'undone')),
  finalized_at TEXT
);

-- 年度初めの手続き期間（学年ごとの開始日と、締切）
CREATE TABLE procedures (
  school_year INTEGER PRIMARY KEY,
  start_dates TEXT NOT NULL,                    -- {"1":"2027-04-07","2":"2027-04-06",...}
  deadline TEXT NOT NULL,                       -- YYYY-MM-DD（この日の終わりまで）
  updated_at TEXT NOT NULL
);

-- 家族ごとの手続きの状態
CREATE TABLE procedure_status (
  school_year INTEGER NOT NULL,
  family_id TEXT NOT NULL REFERENCES families(id),
  done_at TEXT,                                 -- 「確認しました」を押した日時
  sibling_later INTEGER NOT NULL DEFAULT 0,     -- 「入学式の後に追加する」を選んだ
  updated_at TEXT NOT NULL,
  updated_by_slot TEXT,
  PRIMARY KEY (school_year, family_id)
);
