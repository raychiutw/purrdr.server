-- 合併的即時動態(purrdr.server#54、ADR-0004 更新):一個會員一張,最多 5 列。
--
-- live_activity_agents:每個 Agent 一列(配對密鑰雜湊 + 主機端的 Agent 識別),只存狀態與核准卡識別,不存對話內容、標題。
--   state:running 執行中(2 小時過期)、waiting 需要你(24 小時過期)、done 完成(15 分過期);updated_at 是最後一次回報(Unix epoch 毫秒)。
--   approval_id:waiting 時帶的核准卡識別,點開即時動態用它開到核准卡;可空。
-- live_activity_tokens:app 註冊的 Live Activity 推播權杖,每支裝置一個(與 devices.push_token 不同);權杖失效時刪除。
--
-- 新增的會員資料表一律 REFERENCES members(id) ON DELETE CASCADE;配對刪除時 Agent 列一併清掉。

CREATE TABLE live_activity_agents (
  key_hash TEXT NOT NULL REFERENCES push_pairings(key_hash) ON DELETE CASCADE,
  agent_id TEXT NOT NULL,
  member_id TEXT NOT NULL REFERENCES members(id) ON DELETE CASCADE,
  agent TEXT NOT NULL,
  state TEXT NOT NULL CHECK (state IN ('running', 'waiting', 'done')),
  approval_id TEXT,
  updated_at INTEGER NOT NULL,
  PRIMARY KEY (key_hash, agent_id)
);

CREATE INDEX live_activity_agents_member ON live_activity_agents (member_id, state, updated_at);

CREATE TABLE live_activity_tokens (
  device_id TEXT PRIMARY KEY REFERENCES devices(id) ON DELETE CASCADE,
  member_id TEXT NOT NULL REFERENCES members(id) ON DELETE CASCADE,
  token TEXT NOT NULL,
  environment TEXT NOT NULL CHECK (environment IN ('production', 'sandbox')),
  updated_at INTEGER NOT NULL
);

CREATE INDEX live_activity_tokens_member ON live_activity_tokens (member_id);
