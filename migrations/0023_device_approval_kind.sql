-- 新裝置核准推播(purrdr.server#84、purrdr.ios#904):已核准的裝置離線時,主機服務請它核准新裝置。
-- push_kinds 加一種:預設開、https 與 ssh、不限版本(通知內文是固定通用句,不帶驗證碼與新裝置名稱)。
-- 這是帳號層級的安全提醒:送不送不看配對的 `kinds`(關掉也照送,舊配對不必補),清單列出它是讓 app 不改版也看得到。

INSERT INTO push_kinds (code, name_en, name_zh, description_en, description_zh, default_on, transports, sort_order) VALUES
  ('device_approval', 'New device approval', '新裝置核准', 'A new device is asking to join your host and needs your approval.', '有新裝置要加入你的主機,需要你核准。', 1, '["https","ssh"]', 65);
