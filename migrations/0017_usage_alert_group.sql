-- Antigravity 用量通知(purrdr.server#56、ADR-0023):去重要分模型群組。
-- 既有 usage_alert_events 的主鍵不能改,所以新增 usage_alert_group_events:鍵為 (會員, agent, 群組, 週期重置時間, 門檻);
--   沒帶群組的請求仍用舊表,行為不變。resets_at 是 Unix 秒。
-- 種類說明加上 Antigravity(Antigravity 與 Codex 一樣只支援 HTTPS 連線)。

CREATE TABLE usage_alert_group_events (
  member_id TEXT NOT NULL REFERENCES members(id) ON DELETE CASCADE,
  agent TEXT NOT NULL,
  model_group TEXT NOT NULL,
  resets_at INTEGER NOT NULL,
  threshold INTEGER NOT NULL,
  sent_at INTEGER NOT NULL,
  PRIMARY KEY (member_id, agent, model_group, resets_at, threshold)
);

UPDATE push_kinds SET
  description_en = 'Your Claude, Codex or Antigravity plan usage reached 80% or 95% (Codex and Antigravity work over HTTPS only).',
  description_zh = 'Claude、Codex 或 Antigravity 方案用量達 80% 或 95%(Codex 與 Antigravity 只支援 HTTPS 連線)。'
WHERE code = 'usage_alert';
