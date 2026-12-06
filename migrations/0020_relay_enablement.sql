-- 中繼開通(purrdr.server#66、ADR-0019):營運者逐一替會員打開 Relay Mode。
-- relay_mode:0 未開通(預設)、1 已開通;每日上限 daily_relay_limit(入站訊息數)NULL 用預設 100,000。
-- relay_anon_id:給中繼服務用的匿名識別(隨機 32 個十六進位字元,與 email、登入身分無關);只存在後台,不出現在任何 API 回應與日誌。
ALTER TABLE members ADD COLUMN relay_mode INTEGER NOT NULL DEFAULT 0 CHECK (relay_mode IN (0, 1));
ALTER TABLE members ADD COLUMN daily_relay_limit INTEGER CHECK (daily_relay_limit IS NULL OR daily_relay_limit >= 0);
ALTER TABLE members ADD COLUMN relay_anon_id TEXT;

-- 既有會員補值;新會員在 createMember 時產生。
UPDATE members SET relay_anon_id = lower(hex(randomblob(16))) WHERE relay_anon_id IS NULL;
CREATE UNIQUE INDEX members_relay_anon_id ON members (relay_anon_id);
