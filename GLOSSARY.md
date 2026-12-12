# 詞彙表

後台自己定義的詞彙;三個 repo(app、host、server)各自定義、互不統一。app 的名詞(主機、連線、聊天等)見 app repo 的 [`GLOSSARY.md`](https://github.com/raychiutw/purrdr.ios/blob/master/GLOSSARY.md),主機服務與更新頻道的名詞見 host repo 的 `GLOSSARY.md`。

## 後台與會員

**Purrdr 後台**(Backend):
由 Purrdr 營運的伺服器,也就是本 repo:負責會員登入、訂閱權限、主機同步與推播轉送;保管 APNs 金鑰。聊天與終端機不經過它。
_避免_:推播中繼、Push server、API server

**會員**(Member):
以 Sign in with Apple 或 Google 登入 Purrdr 後台的使用者身分;一個會員可以連結兩種登入方式,用任一種都登入同一個會員。已驗證且非私密轉寄的 email 相同時登入就自動歸到同一個會員;其他情況在帳號頁「新增登入方式」,若那種方式已屬於另一個會員,先看兩邊摘要、確認後**合併**(兩邊都有有效訂閱時不能合併)。只有訂閱功能需要會員;聊天與終端機不需要登入(ADR-0007)。
_避免_:User、Account(畫面可說「帳號」,見帳號頁;領域概念與文件仍用「會員」)

**訂閱**(Subscription):
會員的自動續訂方案(商品名稱 Purrdr Plus),開通推播與主機同步。可以購買,也可以用 Apple 的 Offer Code 兌換;權限記在會員身上,不記在裝置上(ADR-0007)。
_避免_:授權碼、License、Pro、Plus(單獨使用時)、推播訂閱

## 推播

**推播配對**:
一台主機與一支裝置之間的推播授權,以配對密鑰識別。一台主機可以配對多支裝置,一支裝置也可以配對多台主機。後台記著每組配對的電腦名稱(app 裡的主機顯示名稱)、主機圖示與收哪些通知種類(ADR-0016);不記主機位址或任何連線資訊。
_避免_:Registration、Pairing token

**通知種類**(Notification kind):
推播通知的分類,例如需要你、完成、可能卡住、仍在等你、主機服務。有哪些種類、名稱與說明、預設開不開、適用的連線方式與需要的主機服務版本,都由後台提供(ADR-0016);每組推播配對各自決定收哪幾種。
_避免_:通知類型、通知分類、Category(那是 iOS 通知的動作類別)

**通知裝置**(Push device):
會員名下會收到通知的一支裝置(至少一組推播配對);同一支裝置在多台主機的配對以裝置 id(存 Keychain 的推播裝置 id,也是主機上配對資料夾的名稱)歸成一台。帳號頁可遠端關閉(撤銷它所有的配對)與改名(這是帳號層級唯一的通知功能,每台主機的通知開關在主機通知頁,`raychiutw/purrdr.ios#742`);舊版 app 的裝置沒有名稱,顯示「未命名裝置」。
_避免_:Device token(那是 APNs 的)、推播主機

**主機在線狀態**(Host presence):
後台知道的一台主機目前是否開著:在線、睡眠中、離線。由主機服務定期送心跳得知,只在有人開了「主機離線」或「主機已恢復」通知時才回報;後台只存最新狀態,不存歷史(ADR-0017)。SSH 主機沒有這個狀態。
_避免_:主機狀態(太籠統)、Uptime、Online status

## 中繼

**中繼服務**(Relay):
由 Purrdr 維護、每位會員一份的 Worker,部署在會員綁定的 Cloudflare 帳號(ADR-0021),轉送 app 與主機服務之間端對端加密的連線(Relay Mode)。它看不到對話與終端機的內容,也**不記錄會員資料**(不存 email、登入身分或主機位址),只認後台簽發的通行憑證。連線偶爾會被平台回收,兩端要能自動重連(ADR-0018);存取控制與用量見 ADR-0019。
_避免_:推播中繼(那是後台的推播轉送)、中繼站

**綁定的 Cloudflare 帳號**:
會員用來執行自己那份中繼服務的 Cloudflare 帳號;一位會員同時只綁一個,可以解綁或更換。後台只記它的帳號 ID、中繼網址與中繼版本,沒綁定的會員領不到中繼憑證(ADR-0021)。取代原本由營運者開通的「中繼開通」。
_避免_:中繼開通(已取消)、自架中繼、Relay 權限

**Cloudflare API 權杖**:
會員在 Cloudflare 建立、只存在輸入它的那支手機上的權杖,App 用它部署與更新中繼服務。後台不存權杖也不存雜湊,只記權杖 ID 與到期日以提示更新。
_避免_:權杖(單獨使用,會跟裝置權杖混淆)、CF 權杖、Relay token

**中繼版本**:
會員帳號裡那份中繼服務的程式版本。App 只往新版更新;低於後台設定的**最低中繼版本**時仍可連線,但提示需要更新。
_避免_:Relay build

**中繼配對**:
一台主機向中繼服務證明身分的金鑰組,比照推播配對:只存雜湊,與推播配對金鑰分開,其中一把外流不影響另一把。
_避免_:Relay token

## 部署環境

後台(Cloudflare Worker + D1)同時存在的兩套部署,資料互不相通。

- **production**:正式使用者連的後台。Worker `purrdr-backend`、D1 `purrdr`。由使用者手動部署。
- **stage**:TestFlight 的 beta app 連的後台,拿來在不影響正式資料的情況下先試新版。Worker `purrdr-backend-stage`、D1 `purrdr-stage`,有自己的 secrets、推播佇列與限流。合併進 `master` 後由 CI 自動部署。

兩者用同一份程式碼與同一批 migration;差別只在 `wrangler.jsonc` 的 `env.stage` 宣告的資源與 secrets。不要寫成「測試環境」或「sandbox」:測試是本機 vitest,sandbox 是 Apple 的沙盒環境,都是別的東西。stage 的推播走 production APNs(TestFlight build 用 production APNs)。

細節見 [`docs/backend.md`](docs/backend.md)「stage 環境」與 [ADR-0001](docs/adr/0001-stage-environment.md)。
