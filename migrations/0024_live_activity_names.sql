-- 即時動態的 workspace、Tab 名稱(purrdr.server#91、purrdr.ios#1215):使用者自己取的名稱,不是對話內容;主機服務每次回報都帶最新的,
-- 沒帶就清成 NULL(覆蓋式更新)。沿用 live_activity_agents 既有的 ON DELETE CASCADE(配對撤銷與會員刪除時連帶清掉)。名稱不進 log。
ALTER TABLE live_activity_agents ADD COLUMN workspace TEXT;
ALTER TABLE live_activity_agents ADD COLUMN tab TEXT;
