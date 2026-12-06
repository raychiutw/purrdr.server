-- 新裝置核准推播(purrdr.server#84、purrdr.ios#904):已核准的裝置離線時,主機服務請它核准新裝置。
-- push_kinds 加一種:預設開、https 與 ssh、不限版本(通知內文是固定通用句,不帶驗證碼與新裝置名稱)。
-- 這是帳號層級的安全提醒:送不送不看配對的 `kinds`(關掉也照送,舊配對不必補),清單列出它是讓 app 不改版也看得到。

INSERT INTO push_kinds (code, name_en, name_zh, description_en, description_zh, default_on, transports, sort_order) VALUES
  ('device_approval', 'New device approval', '新裝置核准', 'A new device is asking to join your host and needs your approval.', '有新裝置要加入你的主機,需要你核准。', 1, '["https","ssh"]', 65);

-- device_approval_events:去重紀錄,以配對為鍵,60 秒內同一組配對不重送(擋主機端的重試與重複請求;隔一段時間的新核准請求會再送)。
--   只在送出(APNs 收下或入佇列消費成功)後保留;配對或會員刪除時一併刪除。時間是 Unix epoch 毫秒。
CREATE TABLE device_approval_events (
  key_hash TEXT PRIMARY KEY REFERENCES push_pairings(key_hash) ON DELETE CASCADE,
  member_id TEXT NOT NULL REFERENCES members(id) ON DELETE CASCADE,
  sent_at INTEGER NOT NULL
);
