-- 每支裝置自己的即時動態清單(purrdr.server#92、purrdr.ios#1215):app 送出這支裝置要顯示的項目(最多 3 筆),後台只對清單內的項目合成那支裝置的卡。
--
-- live_activity_lists:每支「送過清單」的裝置一列;有這一列才是清單模式,沒有就是從沒送過清單(維持自動挑選)。
--   空清單(有這列、沒有項目)是合法的 = 這支裝置沒有卡片。
-- live_activity_list_items:清單的項目,以「配對雜湊 + Agent id」識別(與 live_activity_agents 主鍵一致)。
--   position 是 app 送來的順序(0 起算);不放 FK 到 live_activity_agents,因為 Agent 列過期被清掉後項目仍要保留,再次回報時自動回來。
--   配對撤銷(push_pairings 刪除)時項目連鎖清掉。
--
-- 新增的會員資料表一律 REFERENCES members(id) ON DELETE CASCADE;裝置列刪除時清單一併清掉。

CREATE TABLE live_activity_lists (
  device_id TEXT PRIMARY KEY REFERENCES devices(id) ON DELETE CASCADE,
  member_id TEXT NOT NULL REFERENCES members(id) ON DELETE CASCADE,
  updated_at INTEGER NOT NULL
);

CREATE INDEX live_activity_lists_member ON live_activity_lists (member_id);

CREATE TABLE live_activity_list_items (
  device_id TEXT NOT NULL REFERENCES live_activity_lists(device_id) ON DELETE CASCADE,
  position INTEGER NOT NULL,
  key_hash TEXT NOT NULL REFERENCES push_pairings(key_hash) ON DELETE CASCADE,
  agent_id TEXT NOT NULL,
  member_id TEXT NOT NULL REFERENCES members(id) ON DELETE CASCADE,
  PRIMARY KEY (device_id, position),
  UNIQUE (device_id, key_hash, agent_id)
);

CREATE INDEX live_activity_list_items_member ON live_activity_list_items (member_id);
CREATE INDEX live_activity_list_items_pairing ON live_activity_list_items (key_hash);
