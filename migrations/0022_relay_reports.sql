-- 中繼服務用量回報的去重(purrdr.server#76):每份回報帶一個回報 id,重試送出同一個 id 不重複累加。
-- 只存 id 與收到時間(回報 id 不含會員或房間資訊);超過 48 小時的紀錄在新回報進來時順便清掉。
CREATE TABLE relay_reports (
  id TEXT PRIMARY KEY,
  received_at INTEGER NOT NULL
);
CREATE INDEX relay_reports_received_at ON relay_reports (received_at);
