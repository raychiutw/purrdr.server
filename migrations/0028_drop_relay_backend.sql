-- 後台不再參與中繼(purrdr.server#107、purrdr.host#329):中繼改由房間金鑰驗證,不再發憑證或記錄綁定。
-- 不可逆:正式環境要在新版 app 與主機都發佈後才套用(見 docs/backend.md)。
DROP TABLE relay_tokens;
DROP TABLE relay_bindings;
DROP TABLE relay_pairings;
DROP INDEX members_relay_anon_id;
ALTER TABLE members DROP COLUMN relay_anon_id;
