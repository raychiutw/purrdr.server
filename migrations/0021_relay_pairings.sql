-- 中繼配對與發憑證(purrdr.server#75、ADR-0019)。
-- relay_pairings:一台主機向中繼服務證明身分的金鑰組,比照推播配對只存雜湊,與推播配對金鑰分開。
-- room_id 由後台隨機產生,只放在憑證裡給中繼服務,不用主機名稱或任何能反推身分的東西。撤銷以 revoked_at 標記(之後不能用同一把金鑰復活)。
CREATE TABLE relay_pairings (
  id TEXT PRIMARY KEY,
  member_id TEXT NOT NULL REFERENCES members(id) ON DELETE CASCADE,
  key_hash TEXT NOT NULL UNIQUE,
  room_id TEXT NOT NULL UNIQUE,
  host_name TEXT,
  created_at INTEGER NOT NULL,
  revoked_at INTEGER
);
CREATE INDEX relay_pairings_member ON relay_pairings (member_id);

-- 今日(UTC)每位會員的中繼入站訊息數:由中繼服務回報(#76 寫入),發憑證時讀來判斷額度。
CREATE TABLE relay_daily_usage (
  member_id TEXT NOT NULL REFERENCES members(id) ON DELETE CASCADE,
  day TEXT NOT NULL,
  used INTEGER NOT NULL DEFAULT 0,
  PRIMARY KEY (member_id, day)
);

-- 每個房間目前連線中的 app 裝置代號:由中繼服務回報(#76 寫入),整組取代。reported_at 太舊(中繼服務停止回報)視為沒有。
CREATE TABLE relay_room_devices (
  room_id TEXT NOT NULL REFERENCES relay_pairings(room_id) ON DELETE CASCADE,
  device_code TEXT NOT NULL,
  reported_at INTEGER NOT NULL,
  PRIMARY KEY (room_id, device_code)
);
