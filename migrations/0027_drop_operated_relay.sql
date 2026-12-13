-- 停用 Purrdr 營運的中繼(purrdr.server#101、ADR-0021):用量資料表與開通欄位不再使用。
-- relay_anon_id 保留:憑證的 sub 仍用它。每台主機 3 支裝置由中繼服務本身把關。
DROP TABLE relay_room_devices;
DROP TABLE relay_daily_usage;
DROP TABLE relay_reports;
ALTER TABLE members DROP COLUMN relay_mode;
ALTER TABLE members DROP COLUMN daily_relay_limit;
