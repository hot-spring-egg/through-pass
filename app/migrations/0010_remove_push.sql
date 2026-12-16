-- プッシュ通知をやめる（通知用の鍵の管理が必要になるため、学校の判断で使わない）
-- 年度初めの手続きは、アプリ内の案内・紙のお知らせ・担任の声かけで進める
DROP TABLE IF EXISTS push_queue;
DROP TABLE IF EXISTS push_runs;
DROP TABLE IF EXISTS push_subscriptions;
ALTER TABLE procedures DROP COLUMN notify_hour;
ALTER TABLE procedures DROP COLUMN reminder_days;
