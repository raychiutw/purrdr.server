-- 會員綁定 Cloudflare 帳號(purrdr.server#98、ADR-0021):中繼改跑在會員自己的帳號。
-- 只存非機密資料:帳號 ID、中繼網址、中繼版本、上次更新的裝置;不存 Cloudflare API 權杖或其雜湊。
CREATE TABLE relay_bindings (
  member_id TEXT PRIMARY KEY REFERENCES members(id) ON DELETE CASCADE,
  cf_account_id TEXT NOT NULL,
  relay_url TEXT NOT NULL,
  relay_version TEXT NOT NULL,
  updated_device_id TEXT NOT NULL,
  updated_at INTEGER NOT NULL
);
-- 查「這個帳號是否還有其他會員綁定」。
CREATE INDEX relay_bindings_account ON relay_bindings (cf_account_id);

-- 回報過的權杖 ID 與到期日(到期日可為空);同一權杖 ID 只一筆。
CREATE TABLE relay_tokens (
  member_id TEXT NOT NULL REFERENCES members(id) ON DELETE CASCADE,
  token_id TEXT NOT NULL,
  expires_at INTEGER,
  device_id TEXT NOT NULL,
  reported_at INTEGER NOT NULL,
  PRIMARY KEY (member_id, token_id)
);
