# Purrdr 後台

Cloudflare Worker + D1(決策見本 repo 的 [ADR-0007](adr/0007-membership-and-subscription.md)、[ADR-0016](adr/0016-push-host-name-and-kinds-from-backend.md)、[ADR-0017](adr/0017-host-presence-heartbeat.md),以及 app repo 的 `purrdr.ios#ADR-0004`、`purrdr.ios#ADR-0009`)。從 app repo 的 `backend/` 抽出(保留歷史),公開 repo。負責會員登入、訂閱權限、推播轉送與主機同步;聊天與終端機不經過這裡。目前有會員(#27)、訂閱權限(#28)、推播轉送(#29)與主機同步(#30)。

## 指令

```bash
npm ci
npm test            # Workers 本機測試環境(@cloudflare/vitest-plugin + 本機 D1),不連 Cloudflare、不連 Apple／Google
npm run typecheck   # tsc + 檢查 worker-configuration.d.ts 是否與 wrangler.jsonc 一致
npm run types       # 改了 wrangler.jsonc 之後重新產生 worker-configuration.d.ts
```

## 測試

- 測試對 Worker 送真正的 HTTP 請求(`exports.default.fetch`),看回應與 D1 狀態;D1 套用 `migrations/` 的正式 migration。
- **不用任何真金鑰**:`vitest.config.ts` 每次執行都重新產生測試金鑰(Apple／Google 簽 ID token 的 RSA 金鑰、取代 `.p8` 的 P-256 金鑰、存取權杖密鑰)。
- 對外請求(Apple／Google 的 JWKS、Google Play 的 OAuth token 與 Developer API(`test/google-play.ts` 組 `SubscriptionPurchaseV2` 與 RTDN,Pub/Sub 的 OIDC token 由假的 Google JWKS 簽)、Apple 的 token 與 revoke 端點、APNs)由 `test/fakes.ts` 換掉 global `fetch` 接手;沒預期的對外請求直接丟錯。假 Apple token 端點會驗證後台簽的 client secret(kid、iss、sub、aud、ES256 簽章);假 APNs 端點(`api.push.apple.com`、`api.sandbox.push.apple.com` 的 `/3/device/<token>`)驗證 provider token、記錄 header 與 payload,回應可由測試指定(`apnsReplies`)。
- **App Store 簽章用自建憑證鏈**:`vitest.config.ts` 每次產生一張測試根憑證(P-384,取代 Apple Root CA - G3),以 `APPLE_ROOT_CERTIFICATES` 交給後台信任;`test/app-store.ts` 用它簽中繼(帶 Apple WWDR OID)與葉憑證(帶 App Store 收據簽章 OID),再簽交易、續訂資訊與通知。`test/certificates.ts` 是只用 WebCrypto 的 X.509 產生器，可以做出各種壞掉的鏈(不受信任的根、少 OID、過期、簽發者不符)。後台程式不知道是測試，換成 Apple 的根憑證就是正式驗證。
- TDD 紅綠燈紀錄放在 repo 根目錄的 `.tdd-logs/`(不進 git)。

## API

全部 JSON(camelCase),時間是 ISO 8601。錯誤一律 `{ "error": { "code", "message" } }`,app 依 `code` 判斷。API 不綁平台(Android 之後共用)。

| 方法與路徑 | 權杖 | 說明 |
|---|---|---|
| `POST /v1/sessions` | — | 登入。body `{ provider: "apple"\|"google", idToken, nonce, authorizationCode?, deviceId?, platform?, createMember? }`;`createMember` 選填布林(預設 `true`,不是布林 400 `invalid_request`):帶 `false` 是「只登入」,查無會員時回 404 `member_not_found`、不建立會員、身分、裝置或工作階段(新身分的已驗證 email 與既有會員相同時仍自動合併進那個會員,不算查無會員;Apple 的 authorization code 在判斷前已換過,換到的 refresh token 不保存);Apple 必須帶 `authorizationCode`。`deviceId` 選填,是 app 存在 Keychain 的 UUID(1~64 字元的英數與 `.` `_` `:` `-`,不合 400 `invalid_request`;大小寫不拘,後台一律存小寫):帶了就以它建立或更新裝置,並撤銷這支裝置舊的工作階段(每裝置一個);別的會員在這支裝置上還有未撤銷的工作階段時不動那列,這次登入另建一列裝置(見「規則」的「裝置與工作階段」);沒帶(舊 app)維持每次登入建一個裝置。`platform` 選填(`ios`|`android`,預設 `ios`,不合法 400 `invalid_request`),寫進新建的裝置列。回 `{ accessToken, accessTokenExpiresAt, refreshToken, memberCreated, autoLinked, member }`;新身分的 email 已驗證且非私密轉寄、另一個會員有相同的已驗證 email 時歸到那個會員(`autoLinked: true`、`memberCreated: false`),見「規則」的「登入與自動合併」 |
| `POST /v1/sessions/refresh` | — | body `{ refreshToken }`,換一組新權杖。舊的更新權杖有 60 秒寬限:寬限內重送回傳**同一組**新權杖;寬限外再用舊權杖視為外洩,撤銷該工作階段並回 401。回應同登入，但沒有 `memberCreated` |
| `POST /v1/sessions/revoke` | — | 登出。body `{ refreshToken }`,回 204 |
| `GET /v1/members/me/sessions` | 存取權杖 | 列出自己未撤銷、未過期的工作階段(每裝置一個)。回 `{ sessions: [{ id, deviceId, deviceName, deviceModel, createdAt, lastActiveAt, expiresAt, current }] }`;`current` 是發出這個存取權杖的工作階段;`deviceName`／`deviceModel` 沒有時為 `null`;時間為 ISO 8601。存取權杖所屬的工作階段已撤銷也回 401 |
| `DELETE /v1/members/me/sessions/{id}` | 存取權杖 | 撤銷自己另一支裝置的工作階段(app 要求 Face ID 後才呼叫)。回 204;已撤銷的再撤銷也回 204(冪等);`id` 不存在或屬於別的會員 404 `session_not_found`;是目前這個工作階段 409 `cannot_revoke_current_session`(登出用 `POST /v1/sessions/revoke`)。被撤銷那支裝置的更新權杖立即失效,它已發出的存取權杖最多再活 15 分鐘(只有上面兩支工作階段 API 會即時拒絕) |
| `GET /v1/members/me` | 存取權杖 | 回 `{ member }`。`member.pushUsage`(#36)是今日推播用量 `{ limit, sent, resetsAt }`:`limit` 今日上限(會員欄位 `daily_push_limit`,空值是預設 100)、`sent` 今日(UTC)已送到 APNs 的則數、`resetsAt` 下次歸零的時間(下一個 UTC 0:00,ISO 8601)。登入、更新權杖、連結／合併身分回的 `member` 也帶同一個欄位。`member.relayMode`(#66、ADR-0019)是營運者是否替這位會員開通 Relay Mode(布林,預設 `false`;`false` 時 app 不顯示「中繼模式」)。`member.relayUsage` 是今日中繼用量 `{ limit, used, resetsAt }`,形狀比照 `pushUsage`:`limit` 今日入站訊息數上限(會員欄位 `daily_relay_limit`,空值是預設 100,000)、`used` 今日已用的入站訊息數(中繼服務回報,#76;沒回報是 0)、`resetsAt` 下一個 UTC 0:00、`hosts` 每台沒撤銷的中繼配對(依建立順序)`[{ name, devices, deviceLimit }]`:`name` 主機名稱(沒取名是 `null`)、`devices` 目前連線中的 app 裝置數(中繼服務最近 3 分鐘內的回報)、`deviceLimit` 固定 3。沒開通的會員一樣回 `relayUsage`(`hosts` 是空陣列)。匿名 id 不出現在任何回應 |
| `POST /v1/members/me/identities` | 存取權杖 | 連結另一種登入方式。body 同登入。回 `{ member, mergedMemberId: null }`;身分已屬於另一個會員時**不合併**,回 409 `merge_required`,`error.details` 是合併確認用的摘要(見下方「合併確認」) |
| `POST /v1/members/me/identities/merge` | 存取權杖 | 確認合併。body 同連結(要重新帶憑證)。回 `{ member, mergedMemberId, accessToken, accessTokenExpiresAt }` |
| `DELETE /v1/members/me/identities/{apple\|google}` | 存取權杖 | 解除連結。回 `{ member }` |
| `DELETE /v1/members/me` | 存取權杖 | 刪除會員。回 204 |
| `GET /v1/members/me/subscription` | 存取權杖 | 回 `{ subscription }`;從沒訂閱過是 `null` |
| `POST /v1/members/me/subscription/app-store` | 存取權杖 | 提交 StoreKit 2 交易。body `{ signedTransaction }`(`VerificationResult.jwsRepresentation`)。回 `{ subscription }`;訂閱屬於其他會員回 409 `subscription_in_use`,帶 `error.details`,見下方「訂閱綁定與 App Store 串接」 |
| `POST /v1/members/me/subscription/google-play` | 存取權杖 | Android app 提交 Google Play 購買。body `{ purchaseToken, productId }`。後台向 Google 查證後寫入訂閱,回 `{ subscription }`(`store: "google_play"`)。商品不在白名單或 Google 查不到回 400 `invalid_purchase`;Google 連不上回 502 `store_unavailable`;token 屬於其他會員回 409 `subscription_in_use`(同 App Store,帶 `error.details`);會員已有另一個有效訂閱(任一商店)回 409 `subscription_already_active`。見下方「Google Play 串接」 |
| `POST /v1/members/me/subscription/transfer` | 存取權杖 | 把屬於其他會員的 App Store 訂閱轉給目前會員。body `{ signedTransaction }`。回 `{ subscription, appAccountTokenUpdated }`,見「訂閱轉移」 |
| `POST /v1/members/me/hosts/sync` | 存取權杖 | 主機同步(要有效的 Purrdr Plus)。body `{ changes: [...] }`,回 `{ hosts: [...], deletedHostIds: [...] }`,見下方「主機同步」 |
| `POST /v1/members/me/relay-pairings` | 存取權杖 | 註冊中繼配對(#75、ADR-0019):body `{ keyHash, name? }`(`keyHash` 是主機上那把金鑰 32 bytes 的 SHA-256,小寫 hex)。不需要營運者開通(#98、ADR-0021)。回 201 `{ registered: true }`;重複註冊房間 id 不變。金鑰屬於別的會員 409 `relay_pairing_in_use`;撤銷過的金鑰 409 `relay_pairing_revoked`(要換新金鑰) |
| `DELETE /v1/members/me/relay-pairings/{keyHash}` | 存取權杖 | 撤銷自己的中繼配對(冪等,回 204;不是自己的或不存在也回 204)。撤銷後那把金鑰領不到憑證 |
| `GET /v1/members/me/relay-binding` | 存取權杖 | 查綁定狀態(#98):回 `{ binding }`,沒綁定是 `null`。`binding` 是 `{ accountId, relayUrl, relayVersion, updatedDeviceId, updatedAt, sharedWithOtherMembers, updateRequired, minRelayVersion, tokens: [{ tokenId, expiresAt, deviceId, reportedAt }] }`;`sharedWithOtherMembers` 表示這個 Cloudflare 帳號是否還有其他會員綁定;`updateRequired`(布林)表示 `relayVersion` 低於最低中繼版本(#100,見「最低中繼版本」),`minRelayVersion` 是目前設定的最低版本(沒設是 `null`,此時 `updateRequired` 一定是 `false`)。全部非機密,後台不存 Cloudflare API 權杖或其雜湊 |
| `PUT /v1/members/me/relay-binding` | 存取權杖 | 綁定或更新綁定(#98):body `{ accountId(32 位小寫 hex), relayUrl(wss://網域), relayVersion(1–64 字元), deviceId(自己沒撤銷的裝置,否則 404 `device_not_found`) }`,回 `{ binding }`。換帳號時清掉舊帳號的權杖清單 |
| `DELETE /v1/members/me/relay-binding` | 存取權杖 | 解綁(冪等,回 204),權杖清單一併清掉 |
| `POST /v1/members/me/relay-binding/tokens` | 存取權杖 | 回報權杖(#98):body `{ tokenId, expiresAt(ISO 8601 或 null), deviceId }`;同一 `tokenId` 只記一筆(重報更新到期日與裝置)。沒綁定回 409 `relay_not_bound`;回 `{ binding }` |
| `POST /v1/members/me/relay-tickets` | 存取權杖 | app 領中繼憑證:body `{ keyHash, deviceId }`(`deviceId` 是推播裝置 id,要是自己、沒撤銷的裝置)。回 `{ ticket, expiresAt, relayUrl? }`;憑證 2 分鐘到期,只放匿名 id、房間 id、角色 `app`、裝置代號與時間。`relayUrl`(#98)是這位會員綁定的中繼網址 `wss://<網域>`(不帶路徑,連線路徑就是 `/`);沒綁定或已解綁就省略這個欄位(不是 `null`),主機當成「還沒開通」。會員的中繼版本低於最低中繼版本時憑證照發,另帶 `updateRequired: true` 與 `minRelayVersion`(#100);不需要更新就**省略**這兩個欄位(不是 `false`)。不再檢查營運者開通與每日額度。錯誤碼見下表 |
| `POST /v1/relay/usage-report` | 中繼服務共享密鑰 | 中繼服務回報用量(#76):`Authorization: Bearer <RELAY_REPORT_SECRET>`,body `{ reportId, room, sub, messages, devices }`:`reportId` 這份回報的唯一 id(1–128 字元,重送同一個 id 不重複累加)、`room` 房間 id 與 `sub` 匿名 id(32 位小寫 hex,要對得上同一個中繼配對)、`messages` 這段時間的入站訊息數增量(0–1,000,000,000 的整數,累加到今天 UTC 的用量)、`devices` 目前連線中的 app 裝置代號(最多 16 個 64 位小寫 hex,整組取代,空陣列 = 沒有)。回 `{ accepted: true, duplicate, remaining }`:`remaining` 是這位會員今天(UTC)剩下的額度(上限減已用,最低 0;重送的回報也回目前值),中繼服務用它在連線中途判斷額度用完。不受 IP 限流;日誌不記房間 id、匿名 id 與裝置代號 |
| `POST /v1/relay/host-ticket` | 中繼配對金鑰 | 主機服務領中繼憑證:body `{ key }`(金鑰 64 位小寫 hex)。回 `{ ticket, expiresAt, relayUrl?, updateRequired?, minRelayVersion? }`,角色 `host`;`relayUrl`、`updateRequired`、`minRelayVersion` 同上。不受裝置數上限影響 |
| `POST /v1/members/me/push-pairings` | 存取權杖 | 註冊推播配對(不需要 Plus,#36)。body `{ keyHash, platform: "apns", deviceToken, environment: "production"\|"sandbox", deviceId?, deviceName?, model?, kinds?, name?, icon?, includePreview? }`;`kinds` 是要收的推播種類代號陣列,以 `GET /v1/push-kinds` 的清單為準(未知的代號 400 `invalid_request`;已知但已停用的代號略過、其餘照存,仍回 201,舊 app 的註冊不會因此整個失敗;PATCH 帶已停用的代號仍 400);舊版 app 新配對沒帶 `kinds` 時收 `blocked` 與 `daily_limit_reached`(維持只收「需要你」,上限通知本來就會收到)。`name`(#39,電腦名稱,規則同 `host_name`:控制字元換成空白、頭尾修掉、剩下空的當成沒帶,最長 64 字元)與 `icon: { symbol, color }`(主機圖示:`symbol` 是 SF Symbol 代號,字母、數字與 `.`,1～64 字元;`color` 是 `#RRGGBB` 或短名稱,字母開頭加字母數字,最長 32 字元,例如 `blue`;兩個都要)都選填,不帶不動原值;不存位址、IP 或任何連線資訊。同一個 `keyHash` 再送一次是更新(APNs token 輪替、改偏好;沒帶 `kinds`／`name`／`icon` 保留原本的)。裝置欄位見下方「通知裝置」。`includePreview`(#70)布林,沒帶保留原值(新配對預設 false),不是布林 400,見「通知預覽」。回 201 |
| `GET /v1/push-kinds` | 存取權杖 | 通知種類清單(#39、ADR-0016)。回 `{ kinds: [{ code, name: { en, "zh-Hant" }, description: { en, "zh-Hant" }, defaultOn, alwaysOn, transports, minServiceVersion, minPluginVersion, order }] }`,依 `order`、不含停用的種類;`transports` 是適用的連線方式(`https`／`ssh`),`minServiceVersion`／`minPluginVersion` 是需要的主機服務／主機外掛最低版本(`null` = 不限)。第一版:`blocked`、`done`、`long_work_done`(長時間工作完成,#40,預設關,`order` 25,`minPluginVersion` `0.3.0`、`minServiceVersion` `0.16.0`)、`stuck`、`reminder`、`host_service`、`daily_limit_reached`(今日已達上限)、`device_approval`(新裝置核准,#84,預設開、`order` 65、https 與 ssh、不限版本;帳號層級的安全提醒,送不送**不看**配對的 `kinds`;清單每一項都有 `alwaysOn`(布林),`device_approval` 是 `true`,app 不要顯示成可切換的開關)、`usage_alert`(方案用量,#42,預設開,`order` 70)、`queue_paused`(佇列暫停,#41,預設開、只有 `https`、`minServiceVersion` `0.16.0`,`order` 75)、`host_offline`(主機離線,`order` 80)、`host_recovered`(主機已恢復,`order` 90;這兩種預設關、只有 `https`、`minServiceVersion` 是 `0.16.0`,#43) |
| `GET /v1/members/me/push-pairings?deviceId=` | 存取權杖 | 配對清單(#39)。回 `{ pairings: [{ keyHash, name, icon: { symbol, color }\|null, kinds, includePreview }] }`,`kinds` 是目前開著的種類;帶 `deviceId`(UUID,不合 400)只回那支裝置的,不帶回會員全部;只看得到自己的。不需要訂閱 |
| `PATCH /v1/members/me/push-pairings/{keyHash}` | 存取權杖 | 改一組配對(#39,只改自己的;不是自己的或不存在 404 `pairing_not_found`;不需要訂閱)。body 可帶 `kinds`、`name`、`icon`、`includePreview`(#70,布林,不是布林 400),沒帶的不動,`name`／`icon` 帶 `null` 清掉;驗證同註冊(未知或已停用的種類、壞的名稱或圖示 400,整個請求不動資料)。回 `{ pairing }`(形狀同上面清單的一項) |
| `DELETE /v1/members/me/push-pairings/{keyHash}` | 存取權杖 | 撤銷推播配對(只刪自己的、不存在也算成功、不需要訂閱)。回 204;受影響的即時動態會立刻更新,見「即時動態」 |
| `GET /v1/members/me/push-devices?currentDeviceId=` | 存取權杖 | 會收到通知的裝置(不需要訂閱：到期後仍要能看到並關閉遺失的裝置)。回 `{ devices: [{ deviceId, name, model, hostCount, hosts: [{ keyHash, name, icon }], lastRegisteredAt, current }] }`(`hosts` #39:這支裝置開著通知的主機,`name`／`icon` 沒有時為 `null`),見下方「通知裝置」 |
| `PATCH /v1/members/me/push-devices/{deviceId}?currentDeviceId=` | 存取權杖 | 裝置改名(不需要訂閱)。body `{ name }`,回 `{ device }`;不是自己的或沒有配對回 404 `device_not_found` |
| `DELETE /v1/members/me/push-devices/{deviceId}` | 存取權杖 | 遠端關閉裝置：撤銷它在所有主機的配對(不需要訂閱)。回 204;不是自己的或沒有配對回 404 `device_not_found` |
| `POST /v1/push` | 配對密鑰 | 主機外掛送「需要你」或「完成」、主機服務送「可能卡住」或「仍在等你」:body 只能有 `{ key, workspace, status: "blocked"\|"done"\|"stuck"\|"reminder"\|"queue_paused", pane?, tab?, agent?, workSeconds?, preview? }`(`queue_paused`(#41)必須帶 `pane`,缺少回 400)(`workSeconds`(#40)選填非負整數秒,只有 `done` 有意義:秒數 ≥ 600(門檻固定在後台)、這組配對沒開 `done` 但開了 `long_work_done` 時,改送「長時間工作完成」(`loc-key` 「An agent finished a long task.」,其餘 payload 同 `done`,根層 `status` 仍是 `done`);`done` 開著時照常送 `done`、不重複送;沒帶秒數的舊請求只算 `done`;不是非負整數 400;主機端算不出來時省略欄位,不帶 0)。(`tab`(#31)選填字串,herdr 的 Tab 名稱;控制字元換成空白、頭尾修掉,剩下空的當成沒帶,最長 100 字元,不是字串或太長 400;舊外掛不帶也照常運作)。(`agent`(#91)選填字串,Agent 種類如 `claude`、`codex`、`agy`,格式同即時動態的 `agent`(小寫英數、底線、連字號,最長 32),不合 400;沒帶的舊外掛走不帶參數的內文 `loc-key`;`queue_paused` 收下但不使用)。主機服務送事件:body 只能有 `{ key, event: "host_service_update_available"\|"host_service_updated"\|"host_service_update_rolled_back", version? }`(`host_service_updated` 必須帶 `version`)。測試通知(#19,app 帳號頁「傳送測試通知」):body 只能有 `{ key, event: "test", host_name? }`(`host_name` 選填字串，最長 64 字元，控制字元與換行換成空白、頭尾修掉，剩下空的當成沒帶，不是字串或太長 400)。方案用量通知(#42,偏好 `usage_alert`):body 只能有 `{ key, status: "usage", agent: "claude"\|"codex"\|"agy", threshold: 80\|95, resetsAt, group? }`(`agy` 是 Antigravity;`group`(#56)選填的模型群組,1 到 32 個英數、底線、點或連字號,不合 400;同一週期同一門檻不同群組各算一則)(`resetsAt` 是週期重置的 Unix **秒**,正整數且不超過 4102444800,毫秒或小數 400;不帶 workspace／pane／tab;`agent`、`threshold`、`resetsAt` 型別嚴格,字串形式的數字也 400)。`queue_paused` 見上。新裝置核准(#84,purrdr.ios#904):body 只能有 `{ key, event: "device_approval", expiresAt? }`,多帶驗證碼、新裝置名稱、`pane` 或 `status: "device_approval"` 都 400;不看配對的 `kinds`(離線的已核准裝置一定要收到);同一組配對 60 秒內只送一次(重送回 `{ delivered: false }`);與其他推播共用每組密鑰每分鐘 10 則與每日上限(**照常計入**,額度用完回 429 `daily_limit_reached`);APNs payload:`title-loc-key` 「New device request」、`loc-key` 「A new device wants to join your host.」(通用句,不帶新裝置名稱與驗證碼,主機名稱只經 `aps.alert.subtitle` 放這組配對記的名稱)、`sound: default`、`interruption-level: time-sensitive`、`mutable-content: 1`,根層只有 `pairing` 與 `event: "device_approval"`(沒有 `pane`／`status`／`category`,點擊由 app 依 `event` 處理)。各種形狀互斥;多一個欄位、不認得的 `status`／`event`、`version` 不是語意化版本就 400。回 200 `{ delivered: true }`;種類不在配對的 `kinds` 內、同一事件與版本 24 小時內送過、同一 pane 的佇列暫停 60 秒內送過、或同一週期同一門檻的用量通知送過時不轉 APNs,回 200 `{ delivered: false }`(測試通知不受 `kinds` 與去重影響) |
| `POST /v1/heartbeat` | 配對密鑰 | 主機在線心跳(#43、ADR-0017):主機服務每 5 分鐘送一次。body 只能有 `{ key, state: "online"\|"sleeping" }`,多一個欄位或 `state` 不合法 400,`key` 不是 64 位小寫 hex 400;配對不存在 404 `pairing_not_found`、遠端關閉過回一次 410 `pairing_revoked`(與 `POST /v1/push` 相同)。回 200 `{ needed: true\|false }`:`needed` = 收到心跳的這組配對有沒有開著 `host_offline` 或 `host_recovered`;`false` 時不寫入任何資料(並清掉這組配對既有的心跳資料),主機服務就停送。後台沒有獨立的「主機」識別,以配對密鑰為單位,同一台主機若有多組配對密鑰,各自送各自的心跳。不記 IP、不存歷史 |
| `PUT /v1/members/me/live-activity-token` | 存取權杖 | 註冊這支裝置的 Live Activity 推播權杖(#54,與推播配對的 `deviceToken` 不同,由 app 的 `Activity.pushTokenUpdates` 取得)。body 只能有 `{ deviceId, pushToken(hex), environment: "production"\|"sandbox" }`,回 204;每支裝置一個,再送是更新;`deviceId` 不是自己的裝置 404 `device_not_found`。不需要訂閱 |
| `DELETE /v1/members/me/live-activity-token?deviceId=` | 存取權杖 | 移除這支裝置的 Live Activity 權杖(登出或關閉即時動態),**同時清掉這支裝置的清單**(回到沒送過清單的狀態),不存在也回 204 |
| `PUT /v1/members/me/live-activity-list` | 存取權杖 | 這支裝置的即時動態清單(#92):body 只能有 `{ deviceId, items: [{ pairing, agentId }] }`,整份取代,回 204。`pairing` 是 64 位小寫 hex 配對雜湊(與 content-state 每列的 `pairing` 同格式)、`agentId` 同回報的規則;最多 3 筆,超過 400 `live_activity_list_too_long`;**重複項目去重**(保留第一次),不算錯;空陣列合法 = 這支裝置沒有卡片;項目格式不對或多欄位 400 `invalid_request`;`deviceId` 不是自己的、已撤銷或不存在 404 `device_not_found`;`pairing` 不是自己的(或不存在)404 `pairing_not_found`;`agentId` 不檢查是否已回報過(Agent 列過期後項目仍要保留)。檢查通過後、寫入前配對被撤銷也回 404 `pairing_not_found`(不是 500)。存好後立刻對這支裝置推一次;若這次順手清掉了這個會員過期的 Agent 列,受影響的其他裝置(沒清單的,或清單內有被清掉項目的)也會收到更新或 end。不需要訂閱。合成規則見「即時動態」 |
| `POST /v1/live-activity` | 配對密鑰 | 主機服務回報一個 Agent 的狀態(#54):body 只能有 `{ key, agentId, agent, state: "running"\|"waiting"\|"done", approvalId?, workspace?, tab? }`(`agentId` 與 `approvalId` 是 1~64 字元的英數與 `.` `_` `:` `-`;`agent` 是種類如 `claude`、`codex`、`agy`,小寫英數、底線、連字號,最長 32;`approvalId` 只在 `waiting` 有意義;`workspace`(#91)、`tab` 選填字串,是使用者自己取的名稱(herdr 的 workspace 與 Tab 名稱),規則同推播的 `workspace`／`tab`:控制字元換成空白、頭尾修掉、剩下空的(或 `null`)當成沒帶,各最長 100 字元,不是字串或太長 400;**每次回報覆蓋上一次**,沒帶就清成 NULL(與 `agent`、`approvalId` 一致);名稱不進 log 與錯誤訊息;**不接受 `title` 或任何對話內容**,多一個欄位 400;body 超過 1 KiB 413)。配對不存在 404、遠端關閉過回一次 410(同 `POST /v1/push`)。回 200 `{ delivered: boolean }`:有沒有推到至少一支裝置(沒註冊權杖、權杖失效或連不上 APNs 為 `false`,狀態仍保留)。合成規則見下方「即時動態」 |
| `POST /v1/app-store/notifications` | — | App Store Server Notifications v2 的 webhook。body `{ signedPayload }`,處理完回 200 `{ received: true }` |
| `POST /v1/google-play/notifications` | Pub/Sub OIDC Bearer token | Google Play real-time developer notifications(Pub/Sub push,wrapped 格式 `{ message: { data, messageId }, subscription }`)。token 驗不過回 401 `invalid_notification`;處理完或略過回 200 `{ received: true }`;暫時查不到 Google 回 503(Pub/Sub 會重送)。不限流 |

**合併確認**(#24):連結時身分屬於另一個會員,回
`409 { error: { code: "merge_required", message, details: { canMerge, current, other } } }`;`current` 是目前登入的會員、`other` 是擁有該身分的會員,
兩邊都是 `{ identities: [{ provider, email }], hasActiveSubscription, hostCount }`。`email` 已遮蔽(只留第一個字元與網域,例如 `r***@example.com`;
沒有或格式不對是 `null`,遮蔽函式在 `src/mask-email.ts`,#25 也用它),不回對方的會員 ID。`hasActiveSubscription` 含帳單寬限期,
`hostCount` 不含已刪除的主機。`canMerge` 在兩邊都有有效訂閱時是 `false`。使用者確認後呼叫 `POST /v1/members/me/identities/merge`:
`mergedMemberId` 是被刪除的會員,`member` 是留下的會員;留下的可能是對方,原本的存取權杖屬於被刪的會員(之後 401),
所以回應附留下會員的新 `accessToken`;新存取權杖沿用同一個 `sid`;更新權杖不變(sessions 一併搬過去)。存取權杖要帶 `sid`(同工作階段 API),舊版沒帶 `sid` 的存取權杖回 401。身分沒有屬於任何會員、或本來就是自己的回 409 `no_merge_needed`。

`member` 的形狀:`{ id, identities: [{ provider, email, linkedAt }] }`(email 可能是 Apple private relay,也可能是 `null`)。

`subscription` 的形狀:`{ status, store, productId, expiresAt, gracePeriodExpiresAt, willAutoRenew, pendingReview, billingRetry }`。`status` 依到期與撤銷時間推算,只會是 `active`、`in_grace_period`(扣款失敗、Apple 重試中，仍有權限)、`expired`、`revoked`(退款或撤銷);資料庫記的 `billing_retry`(寬限期結束、Apple 仍在重試,沒有權限)對外是 `expired`、沒有 Plus 權限,另以 `billingRetry: true` 標示(到期後 Apple 仍在嘗試扣款,成功的話訂閱會復活;app 刪除會員前要警告使用者取消訂閱,同「仍會扣款」);不會回 `billing_retry`;`pendingReview` 是遷移合併留下的待處理標記(`true` 時帳號頁提示使用者處理);`store` 是 `app_store`／`google_play`;`willAutoRenew` 在還沒收過續訂資訊時是 `null`。會員有多個訂閱時回有效的那個，其次是最晚到期的。

`changes` 的每一筆是修改(新增也是)`{ id, name, address, port, username, connectionMethod, hostKeyFingerprint, modifiedAt }`
或刪除 `{ id, deleted: true }`;回應的 `hosts` 每一筆是同樣的修改形狀，依 `id` 排序。`id` 是 app 產生的 UUID(後台一律回小寫);
`connectionMethod` 是 `tailscale_ssh`／`openssh`／`https`;`hostKeyFingerprint` 是 `SHA256:` 之後、不補等號的 base64(43 字)或 `null`(還沒確認);
`modifiedAt` 是這支裝置修改那台主機的時間。

**HTTPS 主機**(#63、#250):`address` 只能是主機服務的主機名稱或 IP(不含 scheme、埠、路徑),埠只在 `port`(預設 443,例如 8443);
app 以這兩個欄位組回主機服務位址(loopback 是本機測試、用 http,其他一律 https),沒有另外的位址欄位。`username` 是空字串、
`hostKeyFingerprint` 是 `null`;裝置權杖不在白名單。body 可帶 `connectionMethods: [...]`(這支 app 看得懂的連線方式);
**沒帶的 app 回應不含 HTTPS 主機**(不認得的連線方式會讓整個同步失敗),刪除紀錄照常給。

**主機圖示**(#243):修改可多帶 `icon`(app `HostIcon` 的存檔值，例如 `macMini`、`rack`,「無」是 `none`;後台只檢查是 1–32 個英數字、
不列舉名稱，較新版 app 加的圖示也收)。**沒帶 `icon` 的修改保留已存的圖示**;刪除時清掉。回應只有存過圖示的主機帶 `icon`;
app 遇到沒帶或不認得的值沿用本機圖示(沒有就用預設)。

首次部署(後台還沒上線過，也沒有舊資料):依「上線前要填的東西」填好設定後，先 `npx wrangler d1 migrations apply purrdr --remote`
(套用 `0001`～`0009`),再 `npx wrangler deploy`,最後把後台網址填進 app 的 `BackendConfiguration.swift` 發版。後台是手動部署，
不會跟著 app 發布上線。

存取權杖放在 `Authorization: Bearer <accessToken>`。

### 錯誤碼

| HTTP | code | 何時 |
|---|---|---|
| 400 | `invalid_request` | body 不是 JSON、缺欄位、provider 不認得 |
| 401 | `invalid_id_token` | ID token 簽章、iss、aud、exp、nonce 不對，或 Apple 拒絕 authorization code |
| 401 | `invalid_access_token` | 沒帶、無效、過期，或會員已刪除 |
| 401 | `invalid_refresh_token` | 更新權杖無效、過期、工作階段已撤銷,或寬限(60 秒)外重用舊權杖(同時撤銷該工作階段) → app 要請使用者重新登入 |
| 404 | `session_not_found` | 撤銷工作階段:`id` 不存在或不是自己的 |
| 409 | `cannot_revoke_current_session` | 撤銷工作階段:不能撤銷目前這個(要登出請用 `POST /v1/sessions/revoke`) |
| 404 | `identity_not_linked` | 解除沒有連結的登入方式 |
| 409 | `provider_already_linked` | 連結或確認合併時已經有同一種登入方式(每種最多一個) |
| 400 | `invalid_transaction` | 交易簽章驗不過，或不是這個 app、不是 Purrdr Plus、環境不是 Production／Sandbox(StoreKit 設定檔的交易一律驗不過) |
| 400 | `invalid_notification` | App Store 通知簽章驗不過，或 bundle id、環境(`data.environment` 與交易的 `environment` 不一致也算)、app Apple ID 不對 |
| 400 | `invalid_purchase` | Google Play 購買驗不過:商品不在白名單(或與 Google 回的不一致)、Google 查無此 purchase token |
| 401 | `invalid_notification` | Google Play 通知的 OIDC token 驗不過(簽章、iss、aud、exp、email、email_verified) |
| 502／503 | `store_unavailable` | 暫時問不到 Google Play(綁定回 502、通知回 503 讓 Pub/Sub 重送):沒設定、金鑰或服務帳戶授權有問題、連不上、逾時、429、5xx |
| 403 | `subscription_required` | 需要有效的 Purrdr Plus(主機同步;推播從 #36 起、裝置改名不再需要) |
| 404 | `subscription_not_found` | 轉移的訂閱沒登記在任何會員 |
| 404 | `pairing_not_found` | 送推播的配對密鑰沒有註冊(或已撤銷) |
| 409 | `pairing_in_use` | 這個配對密鑰雜湊已屬於另一個會員 |
| 410 | `pairing_revoked` | APNs 說 device token 已失效(`Unregistered`、`BadDeviceToken`、`DeviceTokenNotForTopic`);配對已刪除 |
| 413 | `invalid_request` | 推播請求 body 超過 2 KB |
| 429 | `rate_limited` | 同一個 IP(`CF-Connecting-IP`)60 秒內超過 60 次(帶 `Retry-After` 秒數;App Store 通知不限流),或推播的這組配對密鑰一分鐘內超過 10 則 |
| 400 | `invalid_request` | 發中繼憑證的 body 缺欄位或格式不對(`key`、`keyHash` 要 64 位小寫 hex,`deviceId` 要合法) |
| 401 | `relay_pairing_invalid` | 主機服務領憑證時,中繼配對金鑰不認得或已撤銷(app 端是 404,同一個代碼) |
| 401 | `invalid_relay_secret` | 中繼服務回報用量時共享密鑰沒帶或不對(會員存取權杖不能當回報密鑰) |
| 404 | `relay_room_unknown` | 回報的房間 id 沒有對應的中繼配對 |
| 409 | `relay_not_bound` | 回報權杖前要先綁定 Cloudflare 帳號(#98) |
| 404 | `device_not_found` | 發 app 憑證、註冊 Live Activity 權杖或送出即時動態清單時 `deviceId` 不是自己的、已撤銷或不存在 |
| 400 | `live_activity_list_too_long` | 即時動態清單超過 3 筆(#92,什麼都不存) |
| 404 | `pairing_not_found` | (同上列,另)送出即時動態清單時 `pairing` 不是這位會員的配對 |
| 409 | `relay_device_limit` | 這台主機已有 3 支 app 裝置在連線(依中繼服務最近的回報;同一支裝置重連不算) |
| 503 | `relay_unavailable` | 後台沒設中繼憑證簽章金鑰(secret `RELAY_TICKET_PRIVATE_KEY`);Relay Mode 上線前的預設狀態 |
| 429 | `daily_limit_reached` | 這個會員今天(UTC)的推播已達每日上限(預設 100,會員欄位 `daily_push_limit` 可調);帶 `Retry-After`(到下一個 UTC 0:00 的秒數)。UTC 0:00 後恢復 |
| 502 | `apns_failed` | APNs 拒絕或連不上(配對保留) |
| 409 | `merge_required` | 連結時身分屬於另一個會員;`error.details` 是合併摘要,確認後改呼叫 `POST /v1/members/me/identities/merge` |
| 409 | `subscription_conflict` | 確認合併時兩邊都有有效訂閱(一個會員只能有一個);什麼都沒動,要先讓其中一邊不再有效 |
| 409 | `no_merge_needed` | 確認合併時身分沒有屬於任何會員,或本來就是自己的 |
| 409 | `subscription_in_use` | 這個 App Store 或 Google Play 訂閱已屬於另一個會員;`error.details` 是 `{ ownerEmail, canTransfer }`(見「訂閱綁定與 App Store 串接」) |
| 409 | `subscription_already_active` | 這個會員已有另一個有效訂閱(一個會員同時最多一個:有效 = 生效中、帳單寬限期、帳單重試期);換訂閱要等原訂閱不再有效 |
| 409 | `subscription_already_owned` | 轉移的訂閱已屬於目前會員 |
| 409 | `last_identity` | 解除最後一種登入方式 |
| 502 | `provider_unavailable` | 連不上 Apple／Google |
| 502 | `apple_revoke_failed` | 刪除會員時撤銷 Sign in with Apple 權杖失敗;資料沒有刪，請稍後重試 |

### 訂閱綁定與 App Store 串接(#25)

**屬於其他會員**:提交的交易(或其 `appAccountToken`)屬於另一個會員時回
`409 { error: { code: "subscription_in_use", message, details: { ownerEmail, canTransfer } } }`。
`ownerEmail` 是擁有者任一登入身分的遮蔽 email(`maskEmail`,例如 `r***@example.com`;擁有者沒有 email 時是 `null`),不回對方的會員 ID。
`canTransfer` 是提交的會員自己沒有佔著有效訂閱名額(生效中、帳單寬限期、帳單重試期;一會員一訂閱),供訂閱轉移(#27,見下方「訂閱轉移」)判斷。

**事件稽核**(`subscription_events`):app 提交的交易記 `client` / `transaction_submitted`;通知記 `store_notification`,`type` 是
`<notificationType>` 或 `<notificationType>.<subtype>`,`notification_uuid` 唯一。

**通知冪等**:同一個 `notificationUUID` 已處理過就直接回 200,不重複處理(Apple 失敗時會重送;Sandbox 只送一次)。
**狀態轉換**:依通知 `data.status`(1 active、2 expired、3 billing retry、4 grace、5 revoked)寫入 `subscriptions.status`:
`active`、`expired`、`billing_retry`、`grace`、`revoked`;REFUND(交易帶 `revocationDate`)記 `refunded`。`GRACE_PERIOD_EXPIRED` 的 status 是 3,對應
`billing_retry`(寬限期結束、Apple 仍在重試)。通知沒帶 `data.status` 時才依通知類型推算。`grace` 之外的狀態都沒有 Plus 權限(`billing_retry` 沒有權限,
但仍佔著一會員一訂閱的名額;會員重新購買另一個訂閱時,已過期的重試中訂閱讓位成 `expired`)。Production 與 Sandbox 通知用同一個網址,依 `data.environment` 區分,
且必須與交易的 `environment` 一致。不認得的訂閱(沒登記、`appAccountToken` 也不是現有會員)略過、回 200,不記事件(事件要掛在訂閱底下)。

**App Store Server API 查證**(`src/app-store-api.ts`):綁定時後台用 ES256 JWT(`kid` = `APP_STORE_API_KEY_ID`、`iss` = `APP_STORE_API_ISSUER_ID`、
`aud` = `appstoreconnect-v1`、`bid` = bundle id、有效 5 分鐘)呼叫 `GET /inApps/v1/subscriptions/{originalTransactionId}`(Get All Subscription Statuses),
主機依交易環境選:Production `api.storekit.apple.com`、Sandbox `api.storekit-sandbox.apple.com`。
- 查得到:以 Apple 回報的最新交易、續訂資訊與狀態為準,記 `store_api` / `status_checked`。
- **查不到或 Apple 不可達都不擋購買**:提交的簽章交易本身已驗過 Apple 憑證鏈,所以以簽章交易為準。Apple 查無此訂閱(404)記 `lookup_not_found`;
  沒設定金鑰、連不上、逾時(5 秒)、429、5xx、或 JWT 被拒(401,查 secret 與 Key ID／Issuer ID)記 `lookup_unreachable`。之後的通知或下一次提交會補上 Apple 的狀態。
- `setAppAccountToken(env, originalTransactionId, memberId, environment)`(`PUT /inApps/v1/transactions/{id}/appAccountToken`)由訂閱轉移(#27)呼叫。Apple 拒絕丟 `AppStoreApiError`(帶 `errorCode`),暫時不可用丟 `AppStoreApiUnavailable`(可重試)。

### 訂閱轉移(#27)

`POST /v1/members/me/subscription/transfer`,body `{ signedTransaction }`:app 提交 StoreKit 簽章交易(`VerificationResult.jwsRepresentation`),證明目前裝置的 Apple ID 擁有該訂閱。
後台驗章(與綁定相同:憑證鏈、bundle id、環境、商品),找到該 original transaction 目前所屬的另一個會員,改歸目前會員。**Face ID 驗證是 app 端的責任,後台不處理。**

成功回 `200 { subscription, appAccountTokenUpdated }`:`subscription` 是目前會員的新訂閱(形狀同 `GET /v1/members/me/subscription`);
`appAccountTokenUpdated` 表示之後的續訂是否已讓 Apple 歸新會員。

| 狀態 | `error.code` | 情境 |
|---|---|---|
| 400 | `invalid_transaction` | 簽章交易驗不過 |
| 404 | `subscription_not_found` | 這個訂閱沒登記在任何會員(不是轉移,走一般綁定 `POST .../subscription/app-store`) |
| 409 | `subscription_already_owned` | 訂閱已屬於目前會員 |
| 409 | `subscription_already_active` | 目前會員已佔著有效訂閱名額(生效中、帳單寬限期、帳單重試期);什麼都沒動 |

**一個 D1 batch(原子)**:改 `subscriptions.member_id`、寫 `subscription_transfers`、寫 `subscription_events`(`client` / `transferred`)。
原會員的推播配對**保留**(推播從 #36 起不需要 Plus,#44 起轉移不再撤銷,主機外掛照常送、不會收到 410)。原會員的 Plus 因訂閱不再屬於它而**立即失效**,主機同步因 `requireActiveSubscription` 回 403 `subscription_required`。

**Set App Account Token**:batch 之後呼叫 `setAppAccountToken`(`appAccountToken` = 新會員 ID),讓之後續訂的交易歸新會員。
**失敗不回滾轉移**(Apple 不可達是常態):記 `subscription_events`(`store_api` / `set_app_account_token_failed`),回應 `appAccountTokenUpdated: false`;成功記 `app_account_token_set`。
後台目前沒有自動重試;`appAccountTokenUpdated: false` 時,續訂通知仍帶舊的 `appAccountToken`,但通知處理**一律先查 `external_id` 的登記歸屬**,
所以訂閱仍屬新會員,不會被舊 token 拉回原會員。

**邊角:重試中的舊訂閱被新購買讓位後才續訂成功**:會員購買新的 original transaction 時,舊的 `billing_retry` 訂閱會被標成 `expired` 讓位;
之後舊訂閱的 `DID_RENEW` 若撞上「一會員一個有效訂閱」的唯一索引,通知不再回 409(Apple 會一直重送),改記 `store_notification` / `slot_conflict_ignored` 並回 200,
舊訂閱維持 `expired`、新訂閱不受影響。代價:使用者其實同時付了兩筆訂閱的錢,需由使用者在 Apple 取消其中一個(或之後把其中一個轉移給另一個會員)。

### 規則

- **更新權杖輪替寬限**(purrdr.server#23):輪替是單一 `UPDATE`(換上新雜湊、舊雜湊記到 `previous_refresh_token_hash`、`rotated_at`、`grace_until = 輪替時間 + 60 秒`),發新與作廢是同一筆原子寫入;登入時撤銷舊工作階段、upsert 裝置、新增工作階段在同一個 D1 batch(交易)。
  - **寬限內重送要回同一組新權杖,但資料庫不能存明文更新權杖**,所以新權杖不是隨機值,而是 `HMAC-SHA256(ACCESS_TOKEN_SECRET, "purrdr-refresh-rotation-v1:" + SHA-256(舊權杖))` 的 base64url。重送時用同一個舊權杖再導一次就得到相同結果,並確認它的雜湊等於目前存的雜湊才回傳。沒有新增 secret、沒有新欄位、沒有任何可還原權杖的密文;只有資料庫(雜湊)或只有舊權杖都導不出新權杖,要同時持有伺服器 secret。取捨:新權杖在給定舊權杖時是確定的,所以保護它靠的是 `ACCESS_TOKEN_SECRET` 保密(它本來就能簽出任何存取權杖);更換這個 secret 會同時讓所有存取權杖與寬限內的重送失效(之後換權杖不受影響)。
  - 寬限外重送舊權杖 → 撤銷該工作階段(新權杖也失效),回 401 `invalid_refresh_token`。只記得「上一個」權杖,更早的權杖查不到,一律當無效權杖(401,不撤銷)。
  - 已撤銷或已過期的工作階段,寬限內的舊權杖也換不到。
  - 登出(`POST /v1/sessions/revoke`)也認寬限內的舊權杖。
- **裝置與工作階段**:`deviceId` 是 app 產生並存 Keychain 的 UUID(後台一律存小寫),**不是秘密、也不證明持有**,所以不能憑它接管別人的裝置:
  - 該裝置列屬於別的會員、而且那個會員在這支裝置上還有未撤銷(未過期)的工作階段時,不動那一列、不撤銷它的工作階段,這次登入另建一列裝置(`anon:` 開頭的佔位 id)照常登入。
  - 沒有這一列、列的 `member_id` 為 `NULL`、屬於同一個會員,或原會員已登出(工作階段都撤銷了)時沿用該列;同一支手機換會員登入屬於最後一種。裝置改歸新會員時,原會員在這支裝置的推播配對一併撤銷(寫 `revoked_push_pairings`、刪 `push_pairings`,同一個 batch),新會員不會收到原會員主機的通知。
  - 沒帶 `deviceId` 的舊 app,每次登入產生一個 `anon:` 佔位裝置列,舊工作階段不會被撤銷(可從別的裝置在列表撤銷);佔位裝置在沒有推播權杖、沒有配對、沒有未撤銷工作階段時(工作階段被登出或被撤銷)連同它的工作階段列一起刪除。已撤銷的佔位工作階段因此查不到,再次撤銷回 404 而不是 204。
  - `deviceId` 只會在持有人自己的 `GET .../sessions` 回應裡出現。
- **nonce**:app 每次登入產生隨機 nonce,把原文送來。Sign in with Apple 交給 Apple 的是 nonce 的 SHA-256(小寫 hex),Google 是原文;後台依此比對 ID token 的 `nonce`。
- **權杖**:存取權杖是 HS256 JWT,15 分鐘;更新權杖 90 天、只存雜湊(`sessions`,每支裝置一個未撤銷的工作階段)、用一次就輪替。存取權杖帶 `sid`(工作階段 ID)。
- **登入與自動合併**(#24):登入的是**新身分**(不屬於任何會員)時,若 token 的 email 已驗證(`email_verified`)、不是 Apple 私密轉寄、且另一個會員有某個身分 `email_verified = 1`、非私密轉寄、email 相同(不分大小寫),就歸到那個會員並新增這個身分(Apple 一樣換 refresh token)。不自動合併:email 沒驗證或沒有、私密轉寄(兩邊任一邊)、符合的會員不只一個(不猜)、符合的會員已有同一提供者的身分(每種最多一個,沿用 `provider_already_linked` 的精神)。這些情形一律建新會員,使用者之後可在帳號頁手動連結。既有身分再次登入不做合併判斷。既有身分再次登入(與確認合併)時 token 沒帶 email,則 email、`email_verified`、`is_private_relay` 都維持原值,不被洗掉。
- **連結與確認合併**(ADR-0007、#24,取代舊的「空會員自動併入」):身分屬於另一個會員時一律先回合併摘要(`merge_required`),不直接合併、也不換 Apple authorization code;使用者確認(app 要 Face ID)後才合併。ADR-0007 原文的「對方有訂閱或同步資料就拒絕」改成下列規則,ADR 另行更新:
  - 兩邊都有**有效訂閱**(佔著名額:生效中、帳單寬限期、帳單重試期,即 `holdsLiveSlot`)→ 409 `subscription_conflict`。合併摘要的 `hasActiveSubscription`／`canMerge` 與此一致(帳單重試期也算 `true`)。
  - 否則**留下資料多的那邊**:有有效訂閱 > 有訂閱列(含過期)或同步主機列(含刪除紀錄) > 空會員;同等時留下目前登入的會員(請求這一邊)。另一邊整個併進來後刪除。
  - 同一個 D1 batch(單一 transaction)搬 `identities`、`subscriptions`、`synced_hosts`、`devices`、`push_pairings`、`sessions`(連同 `revoked_push_pairings`、`host_service_push_events`、`queue_paused_events`、`host_presence`、`usage_alert_events`、`usage_alert_group_events`、`live_activity_agents`、`live_activity_tokens`、`push_delivered_messages`、`push_delivery_failures`、`push_daily_usage`)的歸屬;`push_daily_usage` 同一天兩邊都有時 `sent` 相加、`limit_notified` 取較大,最後刪除被併的會員;任何一步失敗整個 rollback。`synced_hosts` 同一個 `host_id` 兩邊都有時取 `modified_at` 最新者(一樣新留下的那邊)。合併前先把兩邊「狀態還是有效、實際已過期」的訂閱列改成 `expired`,避免佔著有效訂閱的名額。兩邊同時各有有效訂閱的競態由 `subscriptions_one_live_per_member` 擋下,同樣回 `subscription_conflict`。
  - 確認合併時,目前會員已有「剛驗證的那個提供者」→ 409 `provider_already_linked`(同連結;否則合併會悄悄丟掉其中一個,可能是剛驗證的,Apple authorization code 也已消耗),不動資料。
  - 兩邊有同一提供者的身分(不含剛驗證的那個提供者,每個會員每種最多一個)時:留下那邊的保留,被併那邊的丟掉,丟掉的 Apple 身分在合併成功後撤銷 Sign in with Apple 權杖(盡力而為,失敗不擋合併)。搬過來的身分保留原有的 refresh token,不撤銷。
- **解除 Apple**:同時撤銷該 Sign in with Apple 權杖(盡力而為)。
- **訂閱權限**(ADR-0007):app 購買時以 `appAccountToken` 帶入會員 ID;交易與通知都只信任 App Store 簽的 JWS:`x5c` 三張憑證、最上層與 `APPLE_ROOT_CERTIFICATES` 逐位元組相同、逐層簽章正確、中繼與葉帶 Apple 的 OID、在 `signedDate` 時都在有效期間、JWS 是 ES256 由葉憑證簽(與 App Store Server Library 相同，不做線上 OCSP)。另外檢查 bundle id、環境(Production 與 Sandbox 都收：App Review 與 TestFlight 是 Sandbox)、商品、正式環境通知的 app Apple ID。
- **訂閱歸屬**:一個 App Store 訂閱(original transaction)只屬於一個會員。已登記的只屬於原會員;`appAccountToken` 是另一個現有會員時不能被領走(409 `subscription_in_use`);沒有 `appAccountToken`(在 App Store 兌換 Offer Code)或原會員已刪除時，歸提交的會員。
- **通知**:不依通知類型個別處理，而是寫入通知裡的交易與續訂資訊：續訂帶新的到期時間、到期的時間已過、退款與撤銷帶 `revocationDate`、撤銷被取消時不帶。較晚購買的交易取代舊的;同一筆交易只接受簽章時間不早於現有的;續訂資訊也依簽章時間，晚到的舊通知不會蓋掉新狀態。沒登記且 `appAccountToken` 不是現有會員的訂閱略過(回 200)。
- **權限判定**:沒有 `revoked_at`,且到期時間或帳單寬限期還沒過(讀取時依時間推算;`subscriptions.status` 是寫入當下的快照,寫入新訂閱前會先把這個會員已到期的有效列改成 `expired`)。主機同步用 `src/subscriptions.ts` 的 `requireActiveSubscription`(403 `subscription_required`);推播從 #36 起不看訂閱,改成每個會員每日上限。
- **推播**(purrdr.ios#ADR-0004、#29):app 產生 32 bytes 配對密鑰(64 位小寫 hex),只把那 32 bytes 的 SHA-256(小寫 hex)交給後台;密鑰本身只在 app 與主機的 `~/.purrdr/push-<裝置>/pairing`。主機外掛送推播時帶密鑰，後台算雜湊找配對(不需要 Plus) → 種類要在配對的 `kinds` 偏好內、而且還在種類清單裡沒停用(否則回 `{ delivered: false }`,不呼叫 APNs)→ 主機服務事件去重 → 每組密鑰每分鐘 10 則(只計真的要送 APNs 的，偏好或去重擋下的不計，避免擠掉「需要你」;速率限制與 410 對所有種類一致)→ 每會員每個 UTC 日上限(#36,見下方「每日上限」)→ 由後台自己組 APNs payload(狀態推播(`blocked`／`done`／`stuck`／`reminder`,purrdr.server#91,**不相容舊版**)標題 = Tab 名稱,沒有 `tab` 退回 workspace;`aps.alert.subtitle` = 「電腦名稱 · workspace」(電腦名稱是這組配對的名稱(#39),沒有名稱的舊配對只放 workspace;標題已是 workspace 時(沒有 `tab`)副標題只放電腦名稱,不重複);`queue_paused`、主機服務事件與「今日已達上限」通知的 `subtitle` 仍只是電腦名稱,由 app 的 Notification Service Extension 在沒有時補;`queue_paused` 版面不變;狀態推播、主機服務事件與「今日已達上限」通知都帶,測試通知標題已帶 `host_name` 所以不帶;`aps` 另有 `mutable-content: 1`(app 的 Notification Service Extension 可改寫)與 `thread-id` = SHA-256(配對雜湊 + 換行 + workspace),同一配對同一 workspace 的通知疊在一起,不含主機名稱與 tab;主機服務事件與測試通知也帶 `mutable-content: 1`,但沒有 `thread-id`;根層 `pairing`(雜湊)、`pane`、`status`;`category` 讓 app 設定隱藏預覽時的通用文字):
  - **內文帶 Agent(purrdr.server#91)**:請求帶 `agent` 時,下面四種狀態與長時間工作完成改用帶參數的 `loc-key`,`loc-args: [agent]`(`%@` 是 **Agent 種類原值**,例如 `claude`;顯示名稱與縮寫由 app 的字串表或 Notification Service Extension 決定,後台不維護對照表):`blocked` 「%@ needs you.」、`done` 「%@ finished.」、`stuck` 「%@ may be stuck.」、`reminder` 「%@ is still waiting for you.」、長時間工作完成 「%@ finished a long task.」;沒帶 `agent` 時沿用下面不帶參數的 `loc-key`(app 需同時支援兩組)。根層另有 `status`、`pane`、`pairing` 不變。預覽開啟時 `alert.body` 照舊用 `preview`,`loc-key`／`loc-args` 作備援。
  - `blocked`(需要你):`loc-key` 「An agent needs you.」、`interruption-level: time-sensitive`、`category: AGENT_BLOCKED`。
  - `done`(完成):`loc-key` 「An agent finished.」、`interruption-level: active`、`category: AGENT_DONE`。
  - `stuck`(可能卡住,purrdr.server#15):`loc-key` 「An agent may be stuck.」、`interruption-level: active`、`category: AGENT_STUCK`。
  - `reminder`(仍在等你,purrdr.server#15):`loc-key` 「An agent is still waiting for you.」、`interruption-level: time-sensitive`、`category: AGENT_REMINDER`。

    `stuck`、`reminder` 由主機服務偵測(raychiutw/purrdr.host#25),每個狀態期間只送一次;後台不另做去重，由速率限制保護。

  - **通知預覽(`preview`,purrdr.server#70、purrdr.ios#953)**:選用功能,預設關。`done`、`blocked` 可帶 `preview`(Agent 最後一則回覆的開頭,主機端已截斷、去 Markdown、過機密偵測);字串,控制字元換成空白、頭尾修掉、剩下空的當成沒帶,最長 100 字元,`null`、非字串、太長 400;`stuck`、`reminder`、`queue_paused`、主機服務事件、用量通知帶 `preview` 一律 400。配對的 `include_preview` 開著(`POST` 註冊可帶 `includePreview`、`PATCH` 可改、`GET` 回 `includePreview`,布林、預設 false、再註冊沒帶保留原值)時,`aps.alert.body` 用 `preview`,`loc-key`／`loc-args` 維持固定文字當備援;旗標關著時帶了也忽略(不報錯)、payload 與沒帶一樣。**預覽是對話內容,經過後台與 APNs 但不留存**:不進任何資料表、不寫 log、不出現在錯誤訊息或死信紀錄;推播佇列開著時,入佇列前以 AES-GCM 加密(`src/push-preview.ts`:金鑰由 `ACCESS_TOKEN_SECRET` 經 HKDF-SHA256 加標籤 `purrdr-push-preview-v1` 導出,不新增 secret;配對雜湊當 AAD,每次隨機 IV),佇列與死信佇列只有密文(欄位 `previewSealed`,明文 `preview` 不進佇列),消費端送 APNs 前才解開。排隊期間使用者關掉旗標、或密文解不開(被竄改、換成別組配對、`ACCESS_TOKEN_SECRET` 換過)時,消費端退回固定文字、通知照送。鎖定畫面可能被旁人看到,這點由 app 的開關說明提醒。
  - 方案用量通知(purrdr.server#42、purrdr.ios#704,偏好 `usage_alert`):主機端偵測到 Claude／Codex／Antigravity 方案用量跨過 80%／95% 時送 `{ key, status: "usage", agent, threshold, resetsAt, group? }`;同時跨過兩個門檻就各送一則,用量檔沒給重置時間就不送(主機端負責)。`aps.alert`:`title-loc-key` 「Plan usage」、`loc-key` 「Your %@ plan usage reached %@%%.」(`%%` 是字面的 %)、`loc-args: [agent 顯示名("Claude"／"Codex"／"Antigravity"), 門檻百分比字串]`,有電腦名稱時帶 `subtitle`;`interruption-level: active`、`sound: default`、`mutable-content: 1`,沒有 `category`、`pane`、`status`;根層 `pairing`、`event: "usage_alert"`、`agent`、`threshold`、`group`(有帶才有)(app 點擊時開方案用量頁,依 `agent` 定位)。**去重**以**會員**為單位,鍵為 (會員, agent, resetsAt, threshold)(`usage_alert_events`);帶 `group` 的請求鍵多一欄群組,記在 `usage_alert_group_events`(#56、purrdr.host#ADR-0023,`member_id`、`agent`、`model_group`、`resets_at`、`threshold`、`sent_at`,`ON DELETE CASCADE`),沒帶群組的舊請求仍用前一張表、行為不變;兩張表在會員合併時都搬移:每個週期每個門檻只送一次,同一會員多組配對也只送一次——第一組開著 `usage_alert` 而且 APNs 收下的配對登記,之後(包含其他配對)回 200 `{ delivered: false }`;關著 `usage_alert` 的配對不送也不登記。新的 `resetsAt`(下個週期)重新送。APNs 失敗、被每分鐘限速或每日上限擋下時釋放登記,重送可以再試。被去重擋下的不計入每日則數;真的送出的照一般推播計入。種類清單的 `usage_alert`:預設開、`transports` 是最寬鬆的 `["https","ssh"]`(清單每列只有一組),`minServiceVersion` 0.16.0(https)、`minPluginVersion` 0.3.0(Claude 的 ssh);**Codex 與 Antigravity 只有 https**,這點寫在種類說明文字,清單沒有 per-agent 欄位。
  - `queue_paused`(佇列暫停,purrdr.server#41、purrdr.ios#704,偏好 `queue_paused`):body `{ key, workspace, status: "queue_paused", pane, tab? }`,`pane` 必填。`aps.alert`:`title` = workspace;有 `tab` 時 `loc-key` 「Queue paused in %@.」、`loc-args: [tab]`(Tab 名稱不放標題,由 app 字串表組句);沒有 `tab` 時後備 `loc-key` 「Queue paused.」(無 `loc-args`);`interruption-level: active`、`category: AGENT_QUEUE_PAUSED`;根層 `pane`、`status: "queue_paused"` 讓 app 點通知開該 pane 的聊天。**去重**:同一組密鑰＋`pane` 60 秒內只送一次(只用來擋重送與重試,恢復後再暫停會再送)(`queue_paused_events`,APNs 收下後才算送過;重複的回 200 `{ delivered: false }`、不計入每日上限與速率限制;APNs 沒收下、被限速或每日上限擋下時登記一併還回)。主機端承諾同一次暫停只送一次,這裡只擋重試與重複請求;5 分鐘夠涵蓋重試,又短到「恢復後再暫停」(通常相隔更久)會再收到。
  - 主機服務事件(purrdr.server#11,偏好 `host_service`):主機服務以同一份配對檔的密鑰送 `{ key, event, version? }`。標題 `title-loc-key` 「Host service」(不帶 workspace 或主機名稱)、`interruption-level: passive`、`category: HOST_SERVICE_EVENT`,根層 `pairing`、`event` 與 `version`(有帶才有),沒有 `pane`／`status`。內文 `loc-key`:
    - `host_service_update_available`:「A host service update is available.」
    - `host_service_updated`:「Host service updated to %@.」,`loc-args: [version]`(這個事件必須帶 `version`)
    - `host_service_update_rolled_back`:「Host service update failed and was rolled back.」

  - **每日上限**(purrdr.server#36):每個會員每個 UTC 日最多 100 則(`members.daily_push_limit` 有值時以它為準,空值 = 預設 100;營運者直接改欄位調整)。只算真的送到 APNs 而且成功的推播,**測試通知算**;種類偏好、主機服務事件 24 小時去重擋下的、每分鐘限速擋下的、APNs 失敗的都不算。計數是單一原子 UPSERT(`push_daily_usage`),先預留一則、APNs 沒收下再還回去,同時到的請求不會超過上限。
    - 第 N 則(N = 上限)送出後,後台接著送**一則「今日已達上限」通知**到觸發的那支裝置:不計數、送不到也不影響剛送出的那則。**照這組配對的種類開關**(`daily_limit_reached`)決定送不送,關著就不送也不登記;「今日已通知」**每組配對各自登記**(`push_pairings.limit_notified_day`,UTC 日期),每組配對每天最多一則;所以同一會員的另一組配對在上限之後被擋下時(429),若它開著這個種類而且今天還沒通知過,會補收自己的一則。payload:`aps.alert` = `title-loc-key`「Daily notification limit reached」、`loc-key`「You've reached today's limit of %@ notifications. They'll resume at 00:00 UTC.」、`loc-args: [上限]`(字串);`sound: default`、`interruption-level: active`、`mutable-content: 1`,沒有 `category`、`pane`、`status`;根層 `pairing`(配對雜湊)與 `event: "daily_limit_reached"`。
    - 之後當天的推播回 429 `daily_limit_reached`(帶 `Retry-After`,不呼叫 APNs、主機服務事件的去重登記一併還回),UTC 0:00 後恢復。今日用量見 `GET /v1/members/me` 的 `member.pushUsage`。
  - **推播投遞佇列**(purrdr.server#52、purrdr.ios#ADR-0004,`src/push-queue.ts`、`src/push-consumer.ts`):Cloudflare Queues `purrdr-push`,重試 5 次、間隔 30 秒,仍失敗進死信佇列 `purrdr-push-dlq`(`wrangler.jsonc` 的 `queues`;只是設定,佇列要先由人建立,見「上線前要填的東西」)。**開關 `PUSH_QUEUE_ENABLED`**(`vars`;正式環境 `"true"`(#55),測試環境固定 `"false"`):關閉時 `POST /v1/push` 照舊直接送 APNs,行為與之前完全相同;`"true"` 時請求端只驗證、確認種類偏好、計速率限制(超過回 429)後把訊息送進佇列並回 `{ delivered: true }`。入佇列前先做**唯讀預檢**,能判斷的結果與開關關閉時一致:配對不存在 404／已撤銷 410、今日已達上限 429 `daily_limit_reached`(帶 `retry-after`)、去重已登記或請求自帶的到期已過回 `{ delivered: false }`;只有入佇列後才知道的(APNs 結果)才回 `{ delivered: true }`。消費端仍會冪等地登記去重與扣每日則數。
    - **訊息內容**:`{ id, keyHash, push, expiresAt }`,只有配對雜湊(不含密鑰原文)與通知欄位(workspace、status、pane、tab 等,與直接送的 payload 同一界線),**不含對話內容**;`expiresAt`(毫秒)預設入佇列後 10 分鐘。請求可帶選填的 `expiresAt`(Unix 秒,正整數且不超過約西元 2100 年以擋掉誤送毫秒,四種請求都收;排隊內容不含這個欄位),佇列內最多 1 小時,超過的收斂成上限;已過期的不入佇列、不送,回 `{ delivered: false }`(開關開／關一致)。
    - **消費端冪等**(佇列至少送一次):送出前先在 `push_delivered_messages` 登記(claim)訊息 `id`,已登記的重複投遞直接 ack;只有確定沒送出(APNs 失敗等)才釋放登記,所以送出後的記錄步驟失敗、重試時只會 ack、不會重送(代價:極少見的「送出失敗又剛好釋放登記失敗」會丟掉那一則,記在 `push_delivery_failures`)。過期(`expiresAt` 已過)、配對已撤銷或會員已刪除、配對已關掉這個種類(測試通知除外)都不送、直接 ack。
    - **失敗**:訊息登記、去重登記與每日則數先還回去再處理。APNs 回 5xx、429 或連不上算暫時失敗,30 秒後重試;第 6 次投遞(重試 5 次後)仍失敗就 `dead = 1` 並交回佇列進死信佇列。其他 4xx 算永久拒絕,不重試、直接記為死信。權杖失效(410 等)刪配對、今日已達上限都結案不重試。
    - **APNs provider token**:ES256 JWT,`iat` 取整到 45 分,簽章用 RFC 6979 決定性 ECDSA(`@noble/curves` 的 p256,私鑰純量取自 PKCS8 匯出的 JWK `d`),不同 isolate 在同一段簽出位元組相同的權杖;各 isolate 另有快取。
    - **死信看得到原因**:最近一次失敗的種類、次數與原因(例如 `APNs refused: 503 ServiceUnavailable`)寫在 `push_delivery_failures`(`dead = 1` 即死信),不存通知內容;成功送出時該列刪除。
  - **主機在線狀態**(purrdr.server#43、ADR-0017,`src/presence.ts`):`POST /v1/heartbeat` 只存每組配對最後一次心跳時間與目前狀態(`online`／`sleeping`／`offline`),**不記 IP(Cloudflare 的 request 帶 IP,後台不記錄)、不存歷史**,後台無法重建作息;沒有任何配對開著 `host_offline`／`host_recovered` 時不寫入。排程是 Cron Trigger `*/5 * * * *`(`wrangler.jsonc` 的 `triggers.crons`,`src/index.ts` 的 `scheduled`;只是設定,上線由使用者 deploy):
    - **判定**:`online` 且最後心跳超過 15 分鐘 → 改 `offline` 並送 `host_offline`;`sleeping` 不判離線(主機服務睡眠前送 `sleeping`);沒能先回報的(斷電、斷網)照樣判離線。`offline` 之後收到 `online` 心跳 → 改回 `online` 並送 `host_recovered`;`sleeping` 到 `online`(睡眠醒來)不送恢復。轉換都是單一 `UPDATE ... RETURNING` 認領,每次轉換只送一次;之後再離線會再送。
    - **種類開關**:各自照這組配對的 `kinds` 決定送不送(只開恢復的,離線不送、恢復才送)。排程順手把「已沒有開這兩種」的配對的心跳資料清掉。
    - **推播內容**(文字由 app 字串表以 `loc-key` 翻譯):`host_offline` = `title-loc-key` 「Host offline」、`loc-key` 「Your computer appears to be offline.」;`host_recovered` = 「Host back online」、「Your computer is back online.」。`aps.alert.subtitle` = 電腦名稱(有的話)、`sound: default`、`interruption-level: active`、`mutable-content: 1`,沒有 `category`;根層 `pairing` 與 `event`(`host_offline`／`host_recovered`)。
    - **走佇列**(#48):`PUSH_QUEUE_ENABLED` 為 `"true"` 時,離線與恢復通知也入佇列(訊息 `push` 為 `{ kind: "presence", event }`),由消費端送出,享有重試、死信與過期;關閉時照舊由排程直接送。入佇列失敗只記 log、不中斷排程。
    - **每日上限**:沿用 #36 的預留與還回,**這兩種算進每日則數**(只算真的送到 APNs 的);達上限時略過、不補送、也不補送「今日已達上限」通知,而且那次轉換已經消耗,不會因為之後上限放寬或隔天而重送,所以不會有重送風暴。APNs 失敗(含連不上)同樣不重送;APNs 回 410／壞 token 時刪除配對(與 `/v1/push` 一致)。不計每組密鑰每分鐘限速(排程送的,不是外部請求)。
    - **已知限制**:離線期間若主機先回報 `sleeping` 再 `online`,視為睡眠醒來,不送恢復;`sleeping` 的主機若再也沒回報(直接關機)不會被判離線。
  - 測試通知(purrdr.server#19,不是配對的種類，沒有對應的 `kinds`):app 帳號頁按「傳送測試通知」，HTTPS 主機由主機服務的 `push.test` 代送，SSH 主機由 app 經 SSH 在主機上直接 POST,都送 `{ key, event: "test", host_name? }`(不收 `version`、`pane` 或其他欄位)。內容像「需要你」但說明是測試:有 `host_name` 時 `title-loc-key` 「Test: %@ needs you」、`title-loc-args: [host_name]`,沒有時 `title-loc-key` 「Test: Purrdr needs you」(無參數);內文 `loc-key` 「This is a test. When an agent needs your reply or finishes, you'll get a notice like this.」;`sound: default`、`interruption-level: active`(與真正的「需要你」一致),**沒有 `category`**,根層只有 `pairing` 與 `event: "test"`(沒有 `pane`／`status`),點擊只開 app。主機名稱只用在這則通知的標題，不存。不看配對的 `kinds`、不去重(使用者每次按都該收到);不需要 Plus,與狀態推播共用每組密鑰每分鐘 10 則與每日上限(測試通知也算一則)(429 `rate_limited`);配對不存在 404 `pairing_not_found`、已遠端關閉或 APNs 回 410 回 410 `pairing_revoked`、APNs 其他錯誤 502 `apns_failed`。

    `version` 是語意化版本(`1.2.3`,可帶 `-prerelease`、`+build`,不帶 `v`),最長 64 字。同一組密鑰、同一個 `event` 與 `version` 24 小時內只送一次(`host_service_push_events`,APNs 收下後才算送過;重複的回 200 `{ delivered: false }`);`done`、`stuck`、`reminder` 不去重，由速率限制保護。

  外掛與主機服務不能決定推播內容，只能送 workspace 名稱、狀態、pane id、事件種類與版本號，所以對話內容不經過後台與 APNs。APNs provider token(ES256)每 50 分鐘重簽一次。推播配對不算「擋合併的資料」;刪除會員時一併刪除。
- **即時動態**(purrdr.server#54、purrdr.ios#ADR-0004 更新,`src/live-activity.ts`):一個會員一張、最多 5 列、只能點開;同一會員所有主機的 Agent 合成一張。
  - **資料**:`live_activity_agents` 每個 Agent 一列(`key_hash` + `agentId`),只存種類、狀態、核准卡識別、最後回報時間與使用者取的 workspace、Tab 名稱(#91,0024,可空,不進 log);`live_activity_tokens` 是 app 註冊的 Live Activity 權杖(每支裝置一個);`live_activity_lists`、`live_activity_list_items` 是每支裝置自己的清單(#92,0025)。配對撤銷、會員刪除時一併清掉。
  - **排序**:`waiting`(需要你)優先,其次 `running`、`done`;同狀態依最後回報由新到舊(再依 `agentId`)。超過 5 列只留前 5 列,其餘計入 `hidden`;`needsYou` 是全部「需要你」的數量(含被省略的)。
  - **過期**(從最後一次回報算,到點即過期):`running` 2 小時、`waiting` 24 小時、`done` 15 分。每次回報與排程(每 5 分鐘,與主機離線判定同一個 Cron)清掉過期的列並推出更新;全部過期就推 `event: "end"` 結束這張即時動態。過期的列不佔 5 列名額。
  - **推播**:走 `push-delivery` 的共用 APNs 路徑(`deliverLiveActivity`,失效權杖判斷與清除與一般推播同一處 `readApnsRefusal`),`apns-push-type: liveactivity`、`apns-topic: <bundle id>.push-type.liveactivity`、優先權 `waiting` 回報為 10、其餘 5;**這是佇列與每日則數的例外**:不算每日則數、不排佇列、不重試——每次送的都是最新的完整狀態,重送舊狀態沒有意義,更新頻繁也有 Apple 自己的額度;權杖失效(410／`BadDeviceToken`／`Unregistered`)就刪那個權杖;連不上 APNs 不讓回報失敗。`aps`:`{ timestamp, event: "update"|"end", "stale-date"(顯示中的列最早過期的時間,Unix 秒), "dismissal-date"(只有 end), "content-state": { rows, hidden, needsYou } }`,沒有 `alert`。
  - **一列**(`rows[]`):`{ id(agentId), agent, state, host(電腦名稱或 null), pairing(配對雜湊), approvalId(核准卡識別或 null), updatedAt(Unix 秒), workspace?, tab? }`。`workspace`、`tab`(purrdr.server#91)是使用者取的名稱,有才帶、**缺值整個欄位省略**(不送空字串或 null);既有欄位與順序不變,新欄位接在最後,舊版 app 解碼不受影響。**不含對話內容與標題**;回報不接受 `title` 等欄位。Agent 名稱:不另加欄位,app 以 `agent` 種類自己縮寫。點開:app 以 `pairing` 找到主機、`id` 找到 Agent,「需要你」帶 `approvalId` 開到核准卡。
  - **每支裝置的清單**(#92、purrdr.ios#1215):app 用 `PUT /v1/members/me/live-activity-list` 為每支裝置各送一份清單(最多 3 筆,項目 = 配對雜湊 + Agent id)。
    - **沒送過清單的裝置**:行為與上面完全相同(自動挑選、最多 5 列、每次回報都推)。
    - **有清單的裝置**:後台對每支裝置各自合成自己的卡、推到它自己的 Live Activity 權杖,只含清單內的項目;排序、過期規則不變(需要你 → 進行中 → 完成;`running` 2 小時、`waiting` 24 小時、`done` 15 分)。清單項目沒有對應的有效 Agent 列時不出現在卡片上;沒有任何有效列就視同全過期,推 `event: "end"`。
    - **`hidden`、`needsYou`**:5 列上限在清單模式下以清單項目(最多 3)為準,所以 `hidden` 恆為 0;`needsYou` 只算清單內有效列中「需要你」的數量。
    - **空清單**:送出時立刻對這支裝置推 `end`;之後的回報與排程都不再推給它(不自動補),直到 app 再送非空清單。
    - **何時推**:送出清單時立刻推給這支裝置(不論有無變動);送出時順手清掉的過期 Agent 若影響其他裝置(沒清單的,或清單內有被清掉的項目),也推給那些裝置。之後只有「這次回報的 Agent」或「排程剛清掉的過期 Agent」在清單內時才推這支裝置,清單外的回報不推。
    - **保留與清除**:Agent 列過期被清掉後清單項目仍保留,該 Agent 再次回報時自動回到卡片。配對撤銷時該配對的項目連鎖清掉(清單本身與其他項目保留);撤銷(`DELETE push-pairings`、遠端關閉 `DELETE push-devices`)後立刻推更新給受影響的裝置:清單內被清掉項目的裝置推剩下的有效列(沒有就 `end`),沒清單的裝置在有 Agent 列被清掉時推更新(沒有列就 `end`);無關的撤銷不推。會員刪除不推(權杖一併消失);裝置換會員登入時原會員配對被撤銷、APNs 回 410 清掉配對這兩條路徑不推,卡片等到過期。`DELETE live-activity-token`、裝置列刪除、會員刪除時整份清單清掉;APNs 回權杖失效只刪權杖、**不清清單**(app 重新註冊權杖後沿用原清單)。裝置遠端關閉(`DELETE push-devices/{deviceId}`)撤銷的是配對,所以只清掉那些配對的項目。「聊天被關閉」後台沒有訊號,由 app 自己重送清單移除。
  - **app 需對齊**:`content-state` 欄位名與型別(`updatedAt` 是 Unix 秒整數,不是 Swift 預設的 `Date`)、註冊 Live Activity 權杖的時機(`Activity.pushTokenUpdates`)、登出時呼叫 DELETE。
- **通知裝置**(purrdr.server#5):一組配對 = 一支裝置 × 一台主機;註冊配對時帶 `deviceId`(app 產生、存在 Keychain 的 UUID,大小寫不拘、後台存小寫)、`deviceName`(去頭尾空白後 1～64 字，不能含控制字元、格式字元(零寬、bidi 覆寫)與行／段落分隔;改名同規則)、`model`(`iPhone`／`iPad`),同一個 `deviceId` 的配對歸成一台裝置。名稱已存在時註冊不覆蓋(使用者改的名稱以 PATCH 為準)。
  - 清單：`hostCount` = 配對數(開了幾台主機)、`lastRegisteredAt` = 最後註冊或更新配對的時間(epoch 毫秒)、`current` = 是否等於 `currentDeviceId`;不回 device token、配對密鑰與雜湊。只列至少有一組配對的裝置，最新的在前。
  - 舊版 app 沒帶 `deviceId` 的配對以 device token 歸類，`deviceId` 是 `legacy-` 加 token 的 SHA-256 前 32 位 hex,`name`／`model` 為 `null`(app 顯示「未命名裝置」);可用這個 id 撤銷或改名;改名存在 `devices.name`(舊版 app 的新配對以同一組 device token 歸成同一台)。0009 遷移前就存在的舊配對,`devices.id` 是 `token:<device token>`,對外一律換成同一個 `legacy-` 加雜湊的 id,device token 不出後台。
  - 遠端關閉：刪除配對並記入 `revoked_push_pairings`,主機外掛之後用那組密鑰送推播回 410 `pairing_revoked`(外掛據此清掉本機的 `push-<裝置>` 目錄);同一組密鑰重新註冊就恢復。410 只回一次(回完刪掉紀錄，之後是 404),每次遠端關閉時順手刪掉 90 天前的紀錄。以密鑰撤銷(`DELETE .../push-pairings/{keyHash}`,裝置自己關)則照舊回 404。
- **「有資料」的定義**(決定合併時留哪邊):會員只要有 `subscriptions` 列(不論是否過期)或 `synced_hosts` 列(含刪除紀錄)就不是空會員。
- **主機同步**(#30、ADR-0007):
  - 要有效的 Purrdr Plus,讀取也是;到期後資料保留(續訂後接著用),刪除會員時一起刪。
  - 以單一主機為單位**最後修改者勝**:比 `modifiedAt`,比已存的新才取代，一樣新時保留已存的;回應永遠是套用後的整份清單，app 以它為準。
    `modifiedAt` 晚於後台收到的時間(裝置時鐘跑到未來)時以後台時間為準，避免那支裝置永遠贏。
  - **刪除留紀錄**:欄位清空，只留 id 與刪除時間，列在 `deletedHostIds`;之後同一個 id 的上傳一律忽略(即使修改時間較晚),還沒同步到刪除的裝置傳不回來。
  - **只收白名單欄位**:修改與刪除各自的欄位以外，多一個欄位(例如 `password`、`privateKey`、`authentication`、`deviceToken`)整個請求 400 `invalid_request`、什麼都不存。
    私鑰、密碼、passphrase、裝置權杖、登入方式、herdr 路徑與 session、作業系統都不上傳。一次最多 200 筆;任何一筆不合法，整個請求不動資料。
- **限流**(#2):所有 API 依 `CF-Connecting-IP` 每 60 秒最多 60 次(Workers Rate Limiting binding `IP_RATE_LIMITER`,`wrangler.jsonc` 的 `ratelimits`;計數是每個 Cloudflare 據點各自算、近似值)。超過回 429 `rate_limited` 與 `Retry-After: 60`。`POST /v1/app-store/notifications` 不限流：來自 Apple 共用的伺服器 IP,被擋會延後訂閱狀態，且每則都要驗 App Store 簽章。推播另有每組配對密鑰每分鐘 10 則。
- **Apple refresh token**(#3):`identities.apple_refresh_token` 以 AES-GCM 加密(金鑰 secret `APPLE_TOKEN_ENCRYPTION_KEY`,身分的 subject 當 AAD),存 base64(IV ‖ 密文);只在撤銷時解密，解不開(金鑰換過、資料壞掉)視同沒有權杖。更換金鑰會讓既有權杖無法撤銷(之後重新登入時會存新的)。
- **刪除會員**:先撤銷 Sign in with Apple 權杖(Apple 回 200 或 400 都算完成),成功才刪資料;刪除靠 foreign key 的 `ON DELETE CASCADE`。Apple 訂閱不會因此取消，由 app 提醒使用者自行取消。

### 中繼憑證簽章金鑰(#75)

後台用 ES256(P-256)私鑰簽 2 分鐘的中繼憑證,中繼服務只拿公鑰驗簽名。私鑰是選用 secret `RELAY_TICKET_PRIVATE_KEY`(沒設時發憑證回 503 `relay_unavailable`,不影響其他功能,所以不列進 `secrets.required`,stage 自動部署不會因此失敗)。由使用者執行,私鑰不進 repo、文件或記錄:

```bash
openssl ecparam -name prime256v1 -genkey -noout | openssl pkcs8 -topk8 -nocrypt -out relay-ticket.pem
npx wrangler secret put RELAY_TICKET_PRIVATE_KEY < relay-ticket.pem          # production
npx wrangler secret put RELAY_TICKET_PRIVATE_KEY --env stage < relay-ticket.pem   # stage(可用另一把)
```

**公鑰清單(#96、ADR-0021)**:`GET /v1/relay/jwks`(不用登入,`Cache-Control: public, max-age=300`)回 `{ keys: [...] }`,列出目前簽章金鑰的公鑰與 `RELAY_TICKET_PREVIOUS_PUBLIC_KEYS`(SPKI PEM 字串的 JSON 陣列,選用 var)裡的舊公鑰;`kid` 是公鑰的 RFC 7638 SHA-256 指紋,後台簽的憑證標頭帶同一個 `kid`。中繼服務向 `BACKEND_URL` 抓清單並快取,依 `kid` 選金鑰,所以換金鑰不必重新部署中繼。沒設簽章金鑰時回 503 `relay_unavailable`。

**最低中繼版本(#100、ADR-0021)**:選用環境變數 `RELAY_MIN_VERSION`(語意化版本字串,如 `1.2.0`;`wrangler.jsonc` 的 `vars`,production 與 stage 各自設定)。沒設、空字串或不是合法版本就不標註。會員綁定的 `relayVersion` 低於它時,憑證照發,回應標註需要更新:發憑證(app 的 `relay-tickets`、主機的 `host-ticket`)帶 `updateRequired: true` 與 `minRelayVersion`,不需要更新時省略這兩欄;綁定狀態的 `binding.updateRequired`(布林)與 `binding.minRelayVersion` 永遠存在。比較依語意化版本:逐段數字比較(`1.9.0` 低於 `1.10.0`),預發行版(`1.2.0-beta.1`)低於同版正式版,開頭 `v` 與 `+build` 忽略;會員的版本不是合法版本時視為需要更新。舊版客戶端忽略未知欄位,不受影響。

換金鑰:先把舊公鑰(`openssl pkey -in 舊.pem -pubout`)加進 `RELAY_TICKET_PREVIOUS_PUBLIC_KEYS`,再 `wrangler secret put RELAY_TICKET_PRIVATE_KEY` 換新私鑰;舊憑證(2 分鐘)都過期、中繼的快取(5 分鐘)更新後,再把舊公鑰從清單移除。

設完把 `relay-ticket.pem` 備份到安全的地方後刪除本機檔案。更換金鑰後,舊憑證最多 2 分鐘內失效,中繼服務要同時換公鑰。

### 中繼用量回報密鑰(#76)

中繼服務回報用量時以共享密鑰(`Authorization: Bearer`)證明身分。密鑰是選用 secret `RELAY_REPORT_SECRET`(沒設時回報入口回 503 `relay_unavailable`,不影響其他功能,所以不列進 `secrets.required`)。後台與中繼服務各設同一把。由使用者執行,密鑰不進 repo、文件或記錄:

```bash
openssl rand -base64 32 | tr -d '\n' > relay-report-secret.txt    # 至少 32 bytes 的隨機值
npx wrangler secret put RELAY_REPORT_SECRET < relay-report-secret.txt          # production
npx wrangler secret put RELAY_REPORT_SECRET --env stage < relay-report-secret.txt   # stage(可用另一把)
```

同一把密鑰也要設進中繼服務(#77)。設完把檔案刪除。更換時兩邊要同時換,中間中繼服務的回報會被拒(401),它之後的回報會補上,但那段時間的用量不會補算,所以請在尖峰以外的時間換。

### 中繼開通(#66、ADR-0019)

Relay Mode 只開放給營運者開通的會員,預設關閉。營運者以 `wrangler d1 execute` 對 `members` 下 SQL(用會員 `id` 指定,**不要在 SQL、文件或記錄裡寫會員 email**):

```sql
-- 開通
UPDATE members SET relay_mode = 1 WHERE id = '<會員 id>';
-- 關閉
UPDATE members SET relay_mode = 0 WHERE id = '<會員 id>';
-- 調整每日入站訊息數上限(NULL 回到預設 100,000;0 等於立刻停用額度,緊急停止時用)
UPDATE members SET daily_relay_limit = 20000 WHERE id = '<會員 id>';
```

撤銷開通不會主動踢掉已連著的連線,只在建立與重連時檢查(連線平均每小時會被平台回收一次,自然失效);要立刻停止,把 `daily_relay_limit` 設為 0。

## 資料表

見 `migrations/`。`migrations/` 檔頭註解的裸 `ADR-NNNN` 是抽出前的舊寫法(歷史檔案不改):0004、0009 指 app repo(`purrdr.ios#ADR-0004`、`purrdr.ios#ADR-0009`),0010、0023 指 host repo(`purrdr.host#ADR-0010`、`purrdr.host#ADR-0023`),0002、0007、0016、0017 是本 repo 的 ADR。會員架構重做(purrdr.server#22,規格 raychiutw/purrdr.ios#402)之後,所有時間是 Unix epoch 毫秒:

| 表 | 內容 |
|---|---|
| `members` | `id`、`created_at`、`deleted_at`(目前刪除是硬刪,欄位先留)、`daily_push_limit`(每個 UTC 日推播上限,空值 = 預設 100;營運者直接改這個欄位就能調整,例如 `UPDATE members SET daily_push_limit = 1000 WHERE id = ?`)、`relay_mode`(0 未開通、1 已開通,預設 0;#66)、`daily_relay_limit`(每個 UTC 日中繼入站訊息數上限,空值 = 預設 100,000)、`relay_anon_id`(給中繼服務用的匿名識別:隨機 32 個十六進位字元,唯一,與 email、登入身分無關;只存在後台,不出現在任何 API 回應與日誌) |
| `identities` | 登入方式:`provider`(apple\|google)、`subject`、`email`、`email_verified`、`is_private_relay`、`apple_refresh_token`(加密)、`linked_at`;唯一 `(provider, subject)`。`email_verified` 是 token 的 `email_verified`,Apple 私密轉寄一律 0(不參與自動合併) |
| `subscriptions` | 訂閱:`store`(app_store\|google_play)、`external_id`(App Store 的 original transaction ID／Google Play 的 purchase token)、`status`(active\|grace\|billing_retry\|expired\|revoked\|refunded)、`expires_at`、`auto_renew`、`environment`(sandbox\|production)…;唯一 `(store, external_id)`;**部分唯一索引 `subscriptions_one_live_per_member`:每個會員在 `status` 是 active／grace／billing_retry 且 `pending_review = 0` 的列最多一筆**。`pending_review` 是遷移合併留下的「待處理」標記(見下) |
| `subscription_events` | 稽核與冪等:`source`(store_notification\|store_api\|client)、`type`、`notification_uuid`(唯一) |
| `subscription_transfers` | 轉移紀錄:`from_member`、`to_member` |
| `devices` | 一支實體裝置一列(`id` = app 的 Keychain `device_id`):`member_id`(可空)、`platform`(ios\|android)、`name`、`model`、`push_token`、`push_environment`、`revoked_at` |
| `sessions` | 工作階段:每個裝置最多一個未撤銷的(部分唯一索引);`refresh_token_hash`、`previous_refresh_token_hash`、`rotated_at`、`grace_until`(輪替寬限,purrdr.server#23)、`revoked_at` |
| `relay_pairings` | 中繼配對(#75,0021):`key_hash`(唯一,金鑰 32 bytes 的 SHA-256)、`room_id`(唯一,後台隨機產生的 32 位 hex,只放在憑證裡)、`member_id`(`ON DELETE CASCADE`)、`host_name`、`revoked_at`(撤銷標記,撤銷後金鑰不能復活)。與推播配對金鑰分開 |
| `relay_reports` | 用量回報的去重(#76,0022):`id`(回報 id,主鍵)、`received_at`;只存 id 與時間,超過 48 小時的在新回報進來時清掉 |
| `relay_daily_usage` | 每位會員每個 UTC 日的中繼入站訊息數 `used`(主鍵 `(member_id, day)`);中繼服務回報後寫入(#76),發憑證讀它判斷額度 |
| `relay_room_devices` | 每個房間目前連線中的 app 裝置代號(`(room_id, device_code)`,`reported_at`);中繼服務回報時整組取代(#76);`reported_at` 超過 3 分鐘視為沒有 |
| `push_pairings` | 推播配對:`key_hash`(唯一)、`device_id`(→ `devices`;推播權杖在裝置上)、`kinds`(JSON 字串陣列,值是 `push_kinds.code`)、`muted`(靜音清單,JSON,預設 `[]`)、速率限制計數、`host_name`／`host_icon`／`host_icon_color`(#39,電腦名稱與主機圖示,皆可空)、`limit_notified_day`(#39,最後一次收到「今日已達上限」通知的 UTC 日)。0011 替既有配對的 `kinds` 補上 `daily_limit_reached`;`include_preview`(#70,0／1,預設 0:這組配對的「完成」「需要你」是否帶最後回覆的開頭;只有旗標,**預覽文字本身不存**) |
| `push_kinds` | 通知種類清單(#39,ADR-0016):`code`(主鍵)、`name_en`／`name_zh`、`description_en`／`description_zh`、`default_on`(0／1,新配對預設開不開;未帶 `kinds` 的舊版 app 註冊另有固定預設)、`transports`(JSON 陣列)、`min_service_version`／`min_plugin_version`(可空)、`sort_order`、`disabled`(0／1)。新增種類只要 INSERT 一列(migration),不必改程式;停用的種類不在清單裡、不能再開、已存在配對裡的值也不會送 |
| `host_presence` | 主機在線狀態(#43、ADR-0017,0015):`key_hash`(主鍵,→ `push_pairings.key_hash`,`ON DELETE CASCADE`)、`member_id`(`ON DELETE CASCADE`)、`state`(`online`／`sleeping`／`offline`)、`last_seen_at`。每組配對一列,**只存最後一次心跳時間與目前狀態,沒有歷史、不存 IP**;沒有配對開著離線或恢復通知時沒有資料 |
| `live_activity_agents` | 即時動態的 Agent 列(#54,0018):`(key_hash, agent_id)` 為主鍵(`key_hash` → `push_pairings`,`member_id` → `members`,皆 `ON DELETE CASCADE`)、`agent`(種類)、`state`(`running`／`waiting`／`done`)、`approval_id`(可空)、`workspace`、`tab`(可空,#91,0024,每次回報覆蓋)、`updated_at`。**不存對話內容與標題**;過期的列由每次回報與排程清掉 |
| `live_activity_tokens` | Live Activity 推播權杖(#54,0018):`device_id`(主鍵,→ `devices`)、`member_id`(`ON DELETE CASCADE`)、`token`、`environment`、`updated_at`;APNs 回權杖失效時刪除 |
| `live_activity_lists` | 每支「送過即時動態清單」的裝置一列(#92,0025):`device_id`(主鍵,→ `devices ON DELETE CASCADE`)、`member_id`(`ON DELETE CASCADE`)、`updated_at`。**有這列 = 清單模式,沒有 = 從沒送過清單(自動挑選)**;有這列但沒有項目 = 送過空清單(沒有卡片) |
| `live_activity_list_items` | 清單項目(#92,0025):`(device_id, position)` 為主鍵(`device_id` → `live_activity_lists` 連鎖刪除、`position` 是 app 送來的順序)、`key_hash`(→ `push_pairings ON DELETE CASCADE`,配對撤銷時項目一併清掉)、`agent_id`、`member_id`(`ON DELETE CASCADE`);`(device_id, key_hash, agent_id)` 唯一。**不**指向 `live_activity_agents`:Agent 列過期被清掉後項目仍保留。會員合併時 `member_id` 一併搬 |
| `synced_hosts` | 主機同步(沿用既有,欄位本來就符合規格:內容欄位、`modified_at` 當版本、`deleted_at`) |

另外有 `device_approval_events`(#84,新裝置核准推播的 60 秒去重,以配對密鑰雜湊為鍵,`ON DELETE CASCADE`)、`revoked_push_pairings`(遠端關閉的配對)、`host_service_push_events`(主機服務事件的 24 小時去重)與 `push_daily_usage`(#36,每個會員每個 UTC 日一列:`sent` 今日已送到 APNs 的則數;`limit_notified` 欄位 #39 起不再使用,「今日已通知」改記在 `push_pairings.limit_notified_day`)與 `push_kinds`(#39,通知種類清單,見下)與 `queue_paused_events`(#41,佇列暫停的 60 秒去重,以配對密鑰雜湊＋pane 為鍵)與 `usage_alert_events`(#42,方案用量通知去重:`member_id`、`agent`、`resets_at`(Unix 秒)、`threshold`、`sent_at`,主鍵為前四欄,`ON DELETE CASCADE`)。另有 `push_delivered_messages`(#52,佇列消費端的冪等紀錄:`message_id`、`member_id`、`delivered_at`,一天後清掉)與 `push_delivery_failures`(#52,最近一次失敗的 `kind`、`attempts`、`reason`、`dead`、`failed_at`,`message_id` 為主鍵,兩者都 `ON DELETE CASCADE`)。之後新增的會員資料表一律 `REFERENCES members(id) ON DELETE CASCADE`。
`subscriptions` 比規格多的欄位(`current_transaction_id`、`purchased_at`、`revoked_at`、`transaction_signed_at`、`grace_expires_at`、`renewal_signed_at`)是 App Store 的簽章時間與寬限期,晚到的舊通知靠它判斷新舊。

### 0009 遷移(會員架構重做)

`migrations/0009_member_architecture.sql` 同時建新表與搬舊資料(`entitlements` → `subscriptions`、`refresh_tokens` 丟掉、`push_devices` 併入 `devices`、`push_pairings` 的裝置權杖移到 `devices`),搬完就刪舊表。

- **合併**:已驗證 email 相同(不分大小寫)的會員合併成一個,登入方式都保留。舊資料沒有 `email_verified`,判定為:Google 的 email 與 Apple 非私密轉寄(`@privaterelay.appleid.com`)視為已驗證,私密轉寄不參與。群組以共用 email 連起來(三輪傳遞,A~B、B~C 也併成一群)。留下的會員:有有效訂閱者優先,其次最早建立。被合併掉的會員,它的訂閱、主機、推播配對與裝置都歸留下的會員;同一個 `host_id` 取 `modified_at` 最新者。
- **訂閱**:`status` 依遷移當下的時間推算(退款 → revoked、未到期 → active、帳單寬限期內 → grace、其餘 expired)。合併後同一個會員有多個有效訂閱時,到期(含寬限)最晚者保留,其餘標 `pending_review = 1`(保留真實狀態、不佔有效訂閱的名額),之後帳號頁提示使用者處理。
- **登入**:舊的更新權杖全部作廢(沒有搬到 `sessions`),使用者重新登入一次。
- **冪等**:wrangler 以 `d1_migrations` 記錄套用過的 migration,**同一個 migration 只會跑一次**,重複執行 `migrations apply` 不會再動資料(`test/migration-0009.test.ts` 驗證)。這個 migration 本身不能整段重跑(舊表搬完就刪)。
- **回滾**:D1 的 migration 不能 down。套用前先記下目前的 bookmark:`npx wrangler d1 time-travel info purrdr`;出問題用 `npx wrangler d1 time-travel restore purrdr --bookmark=<bookmark>` 還原整個資料庫(保留期間內有效,依 Cloudflare 方案 7 或 30 天),再把 Worker 退回上一版(`npx wrangler rollback`)。還原會丟掉套用後新登入與新訂閱的資料,所以要在 Worker 還沒對外使用新版前決定。
- **順序**:先套用 migration,再 `npx wrangler deploy`(舊版 Worker 讀不了新表,新版 Worker 讀不了舊表,中間會有一小段空窗;兩步請連續做)。**部署由使用者手動執行**。
- 測試:`test/migration-0009.test.ts` 先建出 0001~0008 的舊資料庫、塞一份快照(合併、私密轉寄不合併、兩邊都有有效訂閱、寬限期、退款、裝置與配對、重複主機)再套用 0009;`test/schema.test.ts` 驗證各項限制。
### Google Play 串接(#26)

與 App Store 並列的第二個訂閱來源(`src/google-play.ts`、`src/google-play-api.ts`)。`subscriptions.store = 'google_play'`、`external_id` 是 purchase token(Google 保證全域唯一)。
`GET /v1/members/me/subscription` 與 Plus 權限判定對兩個商店一視同仁,`store` 欄位回 `google_play` 時 iOS 端顯示「透過 Google Play 訂閱」。

**一會員一訂閱跨商店**:有效 = 生效中、寬限期、重試期(on hold),與 App Store 同一個部分唯一索引。會員已有有效的 App Store 訂閱時綁定 Google Play、或反過來,都回 409 `subscription_already_active`。
token 已屬於另一個會員回 409 `subscription_in_use`(`details` 同 #25:遮蔽 email 與 `canTransfer`);`linkedPurchaseToken` 的舊 token 屬於別人、或購買時帶的 `obfuscatedAccountId` 是另一個現有會員也一樣。**不實作 Google 的訂閱轉移**。

**Developer API 查證**:服務帳戶 JWT(RS256;`iss` = `GOOGLE_PLAY_SERVICE_ACCOUNT_EMAIL`、`scope` = `https://www.googleapis.com/auth/androidpublisher`、`aud` = `https://oauth2.googleapis.com/token`、有效 5 分鐘)
向 `oauth2.googleapis.com/token` 換 access token(`jwt-bearer`;每次呼叫換一個,不快取),再呼叫 `GET /androidpublisher/v3/applications/{package}/purchases/subscriptionsv2/tokens/{token}`。
**Google 是這條路徑唯一的購買證明**,所以查不到(400/404/410)回 400 `invalid_purchase`、暫時問不到回 502,都不寫入。purchase token 過期後 60 天就不能再查。

**狀態對應**(`subscriptionState`):

| Google | 我們存的狀態 |
|---|---|
| `ACTIVE` | `active`(`expiryTime` 已過則 `expired`) |
| `CANCELED`(已取消、存取到 `expiryTime`) | `expiryTime` 還沒到 `active`(`auto_renew = 0`),已過 `expired` |
| `IN_GRACE_PERIOD` | `grace`(保留權限) |
| `ON_HOLD` | `billing_retry`(沒有權限;重新購買時讓位成 `expired`,同 App Store) |
| `EXPIRED`、`PAUSED`、`PENDING`、`PENDING_PURCHASE_CANCELED` | `expired`(沒有權限) |

沒有權限的狀態,到期時間會壓到現在以前,免得之後依時間推算又變有效。**撤銷沒有獨立的 `subscriptionState`**(撤銷後 Google 回 `EXPIRED`),只能靠通知:
`SUBSCRIPTION_REVOKED`(12)記 `revoked`、`voidedPurchaseNotification`(訂閱退款或 chargeback,`productType = 1`)記 `refunded`,兩者都設 `revoked_at`、立刻失去權限,且之後的查證不會復活(`revoked_at` 有值就不再覆寫)。

**acknowledge**:新購買 3 天內沒 acknowledge 會被 Google 自動退款並撤銷。綁定或通知查證後,有權限且 `acknowledgementState` 還是 `PENDING` 就由後台 acknowledge
(`POST .../purchases/subscriptions/{productId}/tokens/{token}:acknowledge`;文件寫 2025-05-21 起 `subscriptionId` 不是必要,後台仍帶 productId)。失敗不擋綁定,記 `acknowledge_failed` 事件,下一次查證再送。

**linkedPurchaseToken**(升降級、在 app 內重新訂閱):新 token 綁定時,舊 token 的列改成 `expired`,同一會員不會被一會員一訂閱擋下。通知先於 app 提交到達時(`PURCHASED` 帶新 token),依 `linkedPurchaseToken` 找到舊 token 的會員後綁上新 token。

**RTDN**(`POST /v1/google-play/notifications`):
- 驗 Pub/Sub push 的 OIDC Bearer token:Google 簽章(`googleapis.com/oauth2/v3/certs`)、`iss`(`accounts.google.com`)、`aud` = `GOOGLE_PLAY_PUBSUB_AUDIENCE`、`exp`,且 `email` = `GOOGLE_PLAY_PUBSUB_SERVICE_ACCOUNT_EMAIL`、`email_verified` = true。沒設定一律拒絕。
- 以 `message.messageId` 冪等(事件的 `notification_uuid` 記成 `gp:<messageId>`,`source = store_notification`,`type` 是通知類型名稱如 `RENEWED`、`REVOKED`、`VOIDED`);處理成功後才記,所以 503 後重送會重新處理。
- 通知只代表「狀態變了」:收到後重新向 Google 查證再更新。不認得的 token(沒綁過、`linkedPurchaseToken` 也找不到會員)、測試通知、別的 package、一次性商品通知、格式壞掉的訊息都回 200 略過。
- Google 回 5xx／非 2xx 才會重送(指數退避 100 ms 到 60 秒);後台回 200 即確認。

**設定步驟**(上線前,由人工執行):
1. Google Cloud:建立(或沿用)專案,啟用 **Google Play Android Developer API**。
2. 建立呼叫 API 的服務帳戶,下載 JSON 金鑰。email 填 `wrangler.jsonc` 的 `GOOGLE_PLAY_SERVICE_ACCOUNT_EMAIL`;金鑰全文 `npx wrangler secret put GOOGLE_PLAY_SERVICE_ACCOUNT_KEY < key.json`(只放 `private_key` 的 PEM 也行)。
3. Play Console → 使用者與權限 → 邀請這個服務帳戶 email,授權 App 的 **View financial data**(含查詢訂閱與 acknowledge 所需的權限);授權生效可能要幾小時。
4. `wrangler.jsonc`:`GOOGLE_PLAY_PACKAGE_NAME`(Android package name)、`GOOGLE_PLAY_PRODUCT_IDS`(Play Console 的訂閱商品 ID,逗號分隔;預設與 App Store 同名,不同就改)。
5. RTDN:Google Cloud Pub/Sub 建 topic,把 `google-play-developer-notifications@system.gserviceaccount.com` 設為該 topic 的 **Pub/Sub Publisher**。
6. 建 **push subscription**:endpoint `https://<後台網址>/v1/google-play/notifications`、啟用 authentication(OIDC),選一個服務帳戶(它的 email 填 `GOOGLE_PLAY_PUBSUB_SERVICE_ACCOUNT_EMAIL`)、**audience 填同一個通知網址**(同時填 `GOOGLE_PLAY_PUBSUB_AUDIENCE`)。Pub/Sub 服務代理(`service-<專案編號>@gcp-sa-pubsub.iam.gserviceaccount.com`)要有該服務帳戶的 **Service Account Token Creator** 角色。使用 wrapped 格式(預設)。
7. Play Console → 營利 → 營利設定 → Real-time developer notifications:填 topic 名稱 `projects/<專案>/topics/<topic>`,選「訂閱與撤銷」類通知,按 **Send test message** 確認後台回 200。
8. 新 secret 與 vars 清單:secret `GOOGLE_PLAY_SERVICE_ACCOUNT_KEY`(選用,不在 `secrets.required`;Android 上線前可不設,型別宣告在 `src/env.d.ts`);vars `GOOGLE_PLAY_PACKAGE_NAME`、`GOOGLE_PLAY_SERVICE_ACCOUNT_EMAIL`、`GOOGLE_PLAY_PRODUCT_IDS`、`GOOGLE_PLAY_PUBSUB_SERVICE_ACCOUNT_EMAIL`、`GOOGLE_PLAY_PUBSUB_AUDIENCE`(識別碼,可進 repo;目前除商品 ID 外是 `REPLACE_ME`)。
Android app 購買時要把會員 ID 放進 `obfuscatedAccountId`(對應 App Store 的 `appAccountToken`),後台用它擋下被別人領走的購買。


## 中繼服務(#77、ADR-0018、ADR-0019)

`relay/` 是獨立的 Worker(`purrdr-relay`,stage 是 `purrdr-relay-stage`),有自己的 `wrangler.jsonc`、型別與測試;不連 D1、不存會員資料。測試與型別檢查已併進 `npm test`、`npm run typecheck`(也可單獨跑 `npm run test:relay`、`npm run typecheck:relay`;改了 `relay/wrangler.jsonc` 後 `npm run types:relay`)。

- **連線**:`GET /`,`Upgrade: websocket`,`Authorization: Bearer <憑證>`(後台 #75 發的 2 分鐘憑證)。驗簽名(依憑證標頭的 `kid`,從後台 `GET /v1/relay/jwks` 的公鑰清單選公鑰;清單快取 5 分鐘,遇到沒看過的 `kid` 且距上次抓取超過 30 秒才提前重抓,後台連不上時沿用最多 1 小時的舊快取,否則 503;`kid` 不認得或簽章不符一律 401)、到期、發行者與對象、欄位格式;只在升級時檢查,撤銷不踢已連線的人。錯誤:非升級請求 426、憑證不對 401 `invalid_relay_ticket`、沒設好 503 `relay_unavailable`、app 裝置數已滿 409 `relay_device_limit`、額度用完 429 `relay_quota_exhausted`(帶 `Retry-After`,到下一個 UTC 0:00)。
- **房間**:每台主機一個 Durable Object(Hibernation、SQLite-backed,房間名稱是憑證裡的房間 id)。主機單連線,新的取代舊的(舊的以 `4000` 關閉);app 最多 3 個裝置,同一個裝置代號重連取代自己(舊的 `4000`)。
- **資料格式**:資料一律是二進位訊息(文字訊息以 `1003` 關閉,協定 ping 例外)。app → 主機:中繼在前面接 16 位元組的連線 id;主機 → app:主機在前面接 16 位元組的連線 id,中繼拿掉前綴再轉給那一條。中繼不解讀內容,也不暫存;對方不在線就丟棄並回報。
- **控制訊息**(文字 JSON):給 app `{"type":"peer","state":"up"|"down"}`(主機上線／離線,剛連上時先告知目前狀態);給主機 `{"type":"app","state":"up"|"down","id":"<連線 id,32 位 hex>"}`(剛連上時先收到目前所有 app);丟棄回報 `{"type":"dropped","reason":"host_offline"}`(給 app)與 `{"type":"dropped","reason":"app_offline","id":"…"}`(給主機)。主機被新連線取代時 app 不會收到 `down`。
- **協定 ping**:文字訊息 `ping` 由執行環境自動回 `pong`,不喚醒 Durable Object、不計數。
- **用量**:入站訊息(含因對方不在線被丟棄的)計數;計數記在每條連線的 attachment,休眠不會掉。有訊息或有 app 連線時每分鐘由 alarm 彙總,以 `POST /v1/relay/usage-report` 回報後台(帶回報 id;失敗用同一個 id 重送,後台以 id 去重;後台回 4xx 的回報丟棄)。app 連線有增減時約 5 秒內補報一次。後台回的 `remaining` 為 0 就以 `4429` 關閉該房間所有連線,房間拒絕新連線直到 UTC 0:00。額度判斷最多落後一個回報週期(約 1 分鐘),超出的量很小,不追溯扣除。
- **成本**:有 app 連線的房間每分鐘一次 alarm(每天約 1,440 次請求,Free 方案每日 100,000 次的額度要留意同時在線的房間數);只有主機連線、沒有訊息的房間不排 alarm。
- **日誌**:只有聚合事件(`connect`／`reject`／`close` 的角色與關閉碼、`report` 的訊息數、`report_failed`／`report_dropped`),不記憑證、房間 id、匿名 id、裝置代號、連線 id、IP 與內容。
- **中繼網址 `RELAY_URL`**(#87):後台 `wrangler.jsonc` 的 `vars`(production 與 `env.stage` 各一個;空字串 = 沒設)。目前值:production `wss://purrdr-relay.lean-lean.workers.dev`、stage `wss://purrdr-relay-stage.lean-lean.workers.dev`。格式 `wss://purrdr-relay.<子網域>.workers.dev`、stage 是 `wss://purrdr-relay-stage.<子網域>.workers.dev`(`<子網域>` 是 Cloudflare 帳號的 workers.dev 子網域,部署中繼服務時 `wrangler deploy` 會印出)。只收 `wss://` 加網域(可帶連接埠);帶路徑、query、fragment、帳密都視為不合規格,領憑證的回應就省略 `relayUrl`。網址是識別碼,可以進 repo;換網址只要改這個值並部署後台,app 不用發版。
- **上線前要填的東西**(由使用者手動,不由 Agent 執行):`cd relay && npx wrangler secret put BACKEND_URL`(後台網址)、`npx wrangler secret put RELAY_REPORT_SECRET`(與後台同一把,見「中繼用量回報密鑰」),stage 加 `--env stage`;`npx wrangler deploy`(production 手動)。**stage 由 CI 自動部署**(`deploy-stage.yml` 在後台部署後接著部署 `purrdr-relay-stage`),但 stage 的兩個 secret 仍要先由使用者設好。中繼不再持有公鑰設定,更換後台簽章金鑰時不必動中繼(#96)。沒設 `BACKEND_URL` 或 `RELAY_REPORT_SECRET` 時不收連線(503),所以它們不列進 `secrets.required`。

### 版本查詢與可上傳的建置產物(#97、ADR-0021)

- **版本查詢**:`GET /version`(不需憑證、只收 GET,其他方法 405),回 `{ "version": "1.0.0" }`,帶 `Cache-Control: no-store`。版本來自 `relay/version.json`,在打包時寫進程式。App 用它比對已部署的版本。
- **版本規則**:語意化版本。改了中繼的行為(含連線協定或驗憑證方式)就升 `relay/version.json`;App 只在打包的版本比已部署的新時才上傳,同版不重複部署,打包版比已部署的舊時提示更新 App。
- **取得產物**:`npm run build:relay`(本機以 `wrangler deploy --dry-run` 打包,不連 Cloudflare),輸出到 `relay-artifact/`(不進 git):
  - `index.js`:單一 ES module(minify,不含 source map),匯出 `default`(fetch 入口)與 `Room`(Durable Object)。
  - `manifest.json`:`version`、`mainModule`、`bytes`、`gzipBytes`,以及 multipart 上傳用的 metadata:`initialMetadata`(首次部署,含 `bindings` 的 DO binding 與 `migrations: { new_tag, new_sqlite_classes }`)、`updateMetadata`(更新,不帶 migration)。上傳 `PUT /accounts/{id}/workers/scripts/purrdr-relay`,metadata 放 `metadata` part,module 檔放以 `mainModule` 為名的 part。
- **大小檢查**:壓縮後超過免費方案上限 3 MB 時 `build:relay` 失敗;CI 會跑這一步,測試在 `scripts/tests/relay-artifact.node-test.mjs`。

## stage 環境

TestFlight 的 beta app 連 stage 後台,資料與 production 完全分開(決策見 [ADR-0001](adr/0001-stage-environment.md),名詞見 [`GLOSSARY.md`](../GLOSSARY.md))。`wrangler.jsonc` 的 `env.stage` 是一整組獨立宣告:bindings、vars、secrets 都**不會**從頂層繼承(其餘如 cron 也明確寫出,不依賴繼承規則),新增或修改頂層設定時要同步改 `env.stage`;`scripts/tests/wrangler-stage.node-test.mjs` 檢查兩邊的 vars、secrets 與 binding 有沒有漂移(`npm test` 會跑)。

| 項目 | production | stage |
|---|---|---|
| Worker 名稱 | `purrdr-backend` | `purrdr-backend-stage` |
| 網址 | `https://purrdr-backend.<子網域>.workers.dev` | `https://purrdr-backend-stage.<子網域>.workers.dev` |
| D1 | `purrdr` | `purrdr-stage` |
| 推播佇列 | `purrdr-push`、`purrdr-push-dlq` | `purrdr-push-stage`、`purrdr-push-stage-dlq` |
| 限流 namespace | `1001` | `1002` |
| 部署 | 使用者手動 | 合併進 `master` 後 CI 自動(見下;中繼服務 `purrdr-relay-stage` 接在後台之後一併部署) |

stage 的推播走 production APNs(TestFlight 的 build 用 production APNs;環境由 app 在註冊配對時帶 `environment`,後台不另外判斷),bundle id、Team ID 等識別碼與 production 相同,但 stage 用自己的 Apple 金鑰「Purrdr Stage Key」(Key ID `LSSR4KKRU9`,同一把同時啟用 Sign in with Apple 與 APNs〔Sandbox & Production〕),所以 `env.stage` 的 `APPLE_KEY_ID`、`APNS_KEY_ID` 與 production 不同;`.p8` 只在建立時能下載一次,私鑰存在 stage 的 secret `APPLE_PRIVATE_KEY`、`APNS_PRIVATE_KEY`,不進 repo。後台是哪一個由 app 決定,主機服務照 app 傳入的 endpoint 送。

### 第一次建立(使用者親自做,代理不碰 Cloudflare 資源與 secret)

```bash
npx wrangler d1 create purrdr-stage                 # 把印出的 database_id 填進 wrangler.jsonc 的 env.stage.d1_databases
npx wrangler queues create purrdr-push-stage
npx wrangler queues create purrdr-push-stage-dlq
npx wrangler d1 migrations apply purrdr-stage --env stage --remote
# secrets:四個必填,值與 production 分開產生(尤其 ACCESS_TOKEN_SECRET,避免兩邊的權杖互通)
npx wrangler secret put APPLE_PRIVATE_KEY --env stage < AuthKey_XXXX.p8
openssl rand -base64 48 | npx wrangler secret put ACCESS_TOKEN_SECRET --env stage
npx wrangler secret put APNS_PRIVATE_KEY --env stage < AuthKey_XXXX.p8
openssl rand -base64 32 | npx wrangler secret put APPLE_TOKEN_ENCRYPTION_KEY --env stage
npx wrangler deploy --env stage
```

選用的 `APP_STORE_API_KEY`、`GOOGLE_PLAY_SERVICE_ACCOUNT_KEY` 想在 stage 驗證訂閱時再用 `--env stage` 設。App Store Server Notifications:Production 網址維持指向 production。TestFlight 的購買屬於 Sandbox 環境,想讓 stage 收到的話,把 App Store Connect 的 **Sandbox 伺服器網址**改指 stage(Production 與 Sandbox 本來就可分開設);不改的話 stage 的訂閱狀態只靠 app 提交的簽章交易。

### 自動部署

`.github/workflows/deploy-stage.yml`:合併進 `master`(或手動觸發)後,先跑與 PR 相同的型別檢查與測試,通過才對 stage 套 migration、再部署 stage。migration 失敗就停在那一步,不部署新程式。**production 不自動部署**,仍由使用者手動。

使用者要在 GitHub 的 environment `stage` 設兩個 secret(不進 repo):

| secret | 內容 |
|---|---|
| `CLOUDFLARE_API_TOKEN` | API token,權限:Workers Scripts、D1、Queues 編輯。Cloudflare 的權限是帳號層級,這把 token 技術上也能動 production,所以請照下面限定 environment 的部署分支 |
| `CLOUDFLARE_ACCOUNT_ID` | Cloudflare 帳號 ID |

environment `stage` 要在 GitHub 設定 **Deployment branches 只允許 `master`**(含手動觸發的 `workflow_dispatch`,其他分支不能拿到這兩個 secret)。沒設 `CLOUDFLARE_API_TOKEN`、或 `env.stage` 的 `database_id` 還是 `REPLACE_ME` 時 workflow 只警告、不部署,所以 stage 還沒建好的期間合併不會紅燈。stage 的 Worker secrets(上面的 `wrangler secret put --env stage`)不由 CI 設。

建好之後把 stage 網址回報給 app repo 的對應票(app 的 `BackendConfiguration.swift` 依 beta／正式 build 選網址)。

### migration 規則

stage 先於 production 套用同一批 `migrations/`,所以 migration 一律**向後相容**(expand/contract):加欄位、加表可以;改名或刪欄位要拆成兩個版本,先讓程式不再用、之後的 migration 才刪。這樣 stage 先上新 migration 時,線上 production 的舊程式仍能正常跑。

## 上線前要填的東西

目前沒有真的 Cloudflare 帳號與金鑰，以下都是佔位符(`REPLACE_ME`),上線前由人工提供：

| 項目 | 放哪裡 | 怎麼取得 |
|---|---|---|
| D1 資料庫 ID | `wrangler.jsonc` 的 `database_id` | `npx wrangler d1 create purrdr`,再 `npx wrangler d1 migrations apply purrdr --remote` |
| Sign in with Apple Key ID | `wrangler.jsonc` 的 `APPLE_KEY_ID` | Apple Developer → Keys,建立啟用 Sign in with Apple 的金鑰(綁 `com.raychiu.purrdr`) |
| Sign in with Apple 私鑰 | secret `APPLE_PRIVATE_KEY` | 上一步下載的 `.p8` 全文:`npx wrangler secret put APPLE_PRIVATE_KEY < AuthKey_XXXX.p8` |
| 存取權杖密鑰 | secret `ACCESS_TOKEN_SECRET` | `openssl rand -base64 48 \| npx wrangler secret put ACCESS_TOKEN_SECRET`;更換會讓所有存取權杖失效(更新權杖不受影響) |
| Apple 權杖加密金鑰 | secret `APPLE_TOKEN_ENCRYPTION_KEY` | `openssl rand -base64 32 \| npx wrangler secret put APPLE_TOKEN_ENCRYPTION_KEY`(32 bytes);更換會讓已存的 Sign in with Apple 權杖無法撤銷 |
| 限流 namespace | `wrangler.jsonc` 的 `ratelimits[].namespace_id` | 已填 `1001`;同一個 Cloudflare 帳號內要唯一的正整數字串，跟其他 Worker 重複時改掉 |
| Google OAuth client ID | `wrangler.jsonc` 的 `GOOGLE_CLIENT_IDS` | Google Cloud Console 建立 iOS 類型的 OAuth client(bundle id `com.raychiu.purrdr`);app 端也要填同一個 ID(見下) |
| App ID 開 Sign in with Apple | Apple Developer → Identifiers | `com.raychiu.purrdr` 勾選 Sign in with Apple(app 的 entitlement 已加) |
| 推播佇列(#52) | Cloudflare Queues | `npx wrangler queues create purrdr-push` 與 `npx wrangler queues create purrdr-push-dlq`(死信);兩個都建好、部署後,把 `wrangler.jsonc` 的 `PUSH_QUEUE_ENABLED` 改成 `"true"` 才開始走佇列(切換順序由總 spec purrdr.server#50 決定)。沒建佇列就部署會失敗 |
| 後台網址 | app 的 `src/App/Purrdr/BackendConfiguration.swift` | 部署後的 `https://purrdr-backend.<子網域>.workers.dev` |
| Apple 根憑證 | `wrangler.jsonc` 的 `APPLE_ROOT_CERTIFICATES` | 從 https://www.apple.com/certificateauthority/ 下載 **Apple Root CA - G3**(`AppleRootCA-G3.cer`,DER),核對 SHA-256 指紋與 Apple 公布的相同後 `base64 -i AppleRootCA-G3.cer \| tr -d '\n'` 填入。不是 secret |
| App 的 Apple ID | `wrangler.jsonc` 的 `APP_STORE_APP_APPLE_ID`,以及 app 的 `PurrdrLinks.appStoreID`(`src/PurrdrFeatures/PlusView.swift`) | 已填 `6835416115`(App Store Connect → App 資訊 → Apple ID);兩處要相同 |
| Purrdr Plus 商品 | App Store Connect → 訂閱 | 訂閱群組「Purrdr Plus」,商品 `com.raychiu.purrdr.plus.monthly`(1 個月)、`com.raychiu.purrdr.plus.yearly`(1 年),兩者都有 2 週免費試用(新訂閱者)。價格、顯示名稱與說明要跟 app repo 的 `src/App/Purrdr.storekit` 的意思一致(設定檔的價格只是測試用)。ID 改了要同步 `src/subscriptions.ts` 的 `PLUS_PRODUCT_IDS` 與 app 的 `MemberSubscription.productIDs` |
| Offer Code | App Store Connect → 訂閱 → 優惠代碼 | 送朋友與活動用;不用自訂授權碼(審查規範 3.1.1) |
| App Store Server Notifications | App Store Connect → App 資訊 → App Store 伺服器通知 | 兩個環境各設一次(Apple 允許同一個網址,後台依 `data.environment` 區分):App Store Connect → 我的 App → App 資訊 → App Store 伺服器通知,<br>1. **Production 伺服器網址**填 `https://<後台網址>/v1/app-store/notifications`,版本選 **Version 2**;<br>2. **Sandbox 伺服器網址**填同一個網址,版本選 **Version 2**;<br>3. 填好後用 App Store Server API 的「Request a Test Notification」確認(回 TEST 通知,後台回 200)。通知來源 IP 是 `17.0.0.0/8`;後台回 200 才算收到,非 2xx 時 Production 會重送(Sandbox 不重送) |
| App Store Server API 金鑰 Key ID 與 Issuer ID | `wrangler.jsonc` 的 `APP_STORE_API_KEY_ID`、`APP_STORE_API_ISSUER_ID`(已填 `5UCMXA2DN8` 與 Issuer ID) | App Store Connect → 使用者與存取權限 → 整合 → App 內購買項目 → 產生金鑰;Key ID 在金鑰列表、Issuer ID 在頁面上方。不是 secret,可進 repo(公開 repo 只放識別碼) |
| Google Play 串接 | `wrangler.jsonc` 的 `GOOGLE_PLAY_*` 與 secret `GOOGLE_PLAY_SERVICE_ACCOUNT_KEY` | 步驟見「Google Play 串接」的設定步驟;金鑰沒設定時綁定回 502 `store_unavailable`、通知回 503 |
| App Store Server API 私鑰 | secret `APP_STORE_API_KEY` | 上一步下載的 `.p8` 全文(只能下載一次):`npx wrangler secret put APP_STORE_API_KEY < SubscriptionKey_XXXX.p8`。這把是 In-App Purchase 金鑰,跟 APNs、Sign in with Apple 的金鑰不同;選用(不在 `secrets.required`,可先不設就部署,型別宣告在 `src/env.d.ts`);缺或失效,綁定不查證(記 `lookup_unreachable`),不影響購買 |
| APNs 驗證金鑰 Key ID | `wrangler.jsonc` 的 `APNS_KEY_ID` | Apple Developer → Keys,建立啟用 Apple Push Notifications service (APNs) 的金鑰(環境選 Sandbox & Production);Team ID 沿用 `APPLE_TEAM_ID` |
| APNs 私鑰 | secret `APNS_PRIVATE_KEY` | 上一步下載的 `.p8` 全文:`npx wrangler secret put APNS_PRIVATE_KEY < AuthKey_XXXX.p8` |
| App ID 開推播 | Apple Developer → Identifiers | `com.raychiu.purrdr` 勾選 Push Notifications 與 Time Sensitive Notifications(app 的 entitlement 已加 `aps-environment` 與 time-sensitive) |
| 主機外掛的公開 repo | GitHub | 主機外掛在公開 repo `raychiutw/purrdr.host` 的 `host-plugin/`(已發佈;herdr 以 `OWNER/REPO/SUBDIR` 安裝 `raychiutw/purrdr.host/host-plugin`);app 的 `PushSettings.pluginSource` 要一致。外掛的後台網址在配對檔裡，由 app 寫入 |
| 隱私權政策網址 | app 的 `PurrdrLinks.privacyPolicy`(`src/PurrdrFeatures/PlusView.swift`)、App Store Connect | 已是 `https://raychiutw.github.io/purrdr/privacy/`;網頁原始碼在 app repo 的 `docs/site/purrdr/`,要發佈到 `raychiutw.github.io` repo 的 `purrdr/` 資料夾(見 app repo 的 `docs/launch/checklist.md`) |
| 使用條款 | App Store Connect 的 License Agreement | 目前用 Apple 標準 EULA(`PurrdrLinks.termsOfUse`);改用自訂條款時兩邊一起換 |
| Google client ID(app 端) | app 的 `src/App/Purrdr/BackendConfiguration.swift` | 同上面的 iOS OAuth client ID |

`APPLE_TEAM_ID`(`8Z6WVFJ574`)、`APPLE_CLIENT_ID`(bundle id)與 `APP_STORE_APP_APPLE_ID`(`6835416115`)已是真值。隱私權政策要寫明：後台保存登入身分的 subject 與 email(可能是 Apple 轉寄地址)、Sign in with Apple refresh token(加密存放，只用於撤銷)、訂閱紀錄(App Store 的 original transaction ID、商品、購買與到期時間、退款或撤銷時間、自動續訂狀態)、推播配對(配對密鑰的雜湊、APNs device token 與環境);推播經過後台時只有 workspace 名稱、狀態與 pane id,後台不保存。
會員開啟主機同步時，另保存每台主機的名稱、位址與埠、使用者名稱、連線方式(Tailscale SSH／OpenSSH／HTTPS)、host key 指紋、HTTPS 主機的主機服務位址與修改時間，
以及已刪除主機的 id 與刪除時間;後台可讀(TLS 傳輸、Cloudflare 靜態加密，不做端對端加密)。私鑰、密碼、passphrase、裝置權杖永不上傳。刪除會員時一併刪除。

使用 App Store Server API(綁定時查證、之後訂閱轉移改 appAccountToken),需要 In-App Purchase 金鑰(`.p8`):識別碼放 `wrangler.jsonc`,私鑰只放 secret `APP_STORE_API_KEY`,不進 repo。這把金鑰沒有設定時,權限仍靠 app 提交的簽章交易與 App Store Server Notifications。
