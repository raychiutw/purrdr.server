-- 通知內文帶最後回覆的開頭(purrdr.server#70、purrdr.ios#953):每組配對一個旗標,預設關。
-- 預覽文字本身不存:不進任何資料表、不寫 log;進推播佇列時以 AES-GCM 加密(見 src/push-preview.ts),所以這裡只有旗標。
ALTER TABLE push_pairings ADD COLUMN include_preview INTEGER NOT NULL DEFAULT 0 CHECK (include_preview IN (0, 1));
