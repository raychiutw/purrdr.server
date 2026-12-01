-- 推播投遞佇列(purrdr.server#52、ADR-0004):消費端的冪等紀錄與失敗原因。
--
-- push_delivered_messages:已送到 APNs 的佇列訊息 id。佇列至少送一次,同一則再來時查到就略過,不會送兩次。
--   只需要撐過重送窗口,消費端順手清掉一天前的列。delivered_at 是 Unix epoch 毫秒。
-- push_delivery_failures:最近一次失敗的原因,維護者查死信用。attempts 是已投遞次數;dead = 1 表示不會再重試
--   (重試用盡進死信佇列,或 APNs 永久拒絕)。成功送出時該列刪除。不存內容,只存種類與原因。
--
-- 新增的會員資料表一律 REFERENCES members(id) ON DELETE CASCADE。

CREATE TABLE push_delivered_messages (
  message_id TEXT PRIMARY KEY,
  member_id TEXT NOT NULL REFERENCES members(id) ON DELETE CASCADE,
  delivered_at INTEGER NOT NULL
);

CREATE INDEX push_delivered_messages_at ON push_delivered_messages (delivered_at);

CREATE TABLE push_delivery_failures (
  message_id TEXT PRIMARY KEY,
  member_id TEXT NOT NULL REFERENCES members(id) ON DELETE CASCADE,
  kind TEXT NOT NULL,
  attempts INTEGER NOT NULL,
  reason TEXT NOT NULL,
  dead INTEGER NOT NULL DEFAULT 0 CHECK (dead IN (0, 1)),
  failed_at INTEGER NOT NULL
);
