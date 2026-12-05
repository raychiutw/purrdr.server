# 後台新增獨立的 stage 部署環境

TestFlight 的 beta app 要能試新版,又不能污染 production 的會員、訂閱與推播資料。後台因此多一套 **stage** 部署(名詞見 [`GLOSSARY.md`](../../GLOSSARY.md)),與 production 資料完全分開。三個 repo 共用的 beta 頻道決策見 `raychiutw/purrdr.host` 的 `docs/adr/0001-update-channels.md`;本 ADR 只記後台這一側。

## 決定

- `wrangler.jsonc` 新增 `env.stage`,宣告自己的 D1(`purrdr-stage`)、推播佇列、限流 namespace、vars、cron 與 secrets。Cloudflare 的 bindings、vars、secrets 不會從頂層繼承,所以整組各自寫(cron、observability 等能繼承的也明確寫出,不依賴規則);新增頂層設定時要同步改 `env.stage`,`scripts/tests/wrangler-stage.node-test.mjs` 檢查兩邊的 vars、secrets、binding 沒有漂移。
- 合併進 `master` 後 CI 先對 stage 套 migration,再部署 stage。**production 維持手動部署**,Release 也不部署。
- migration 一律向後相容(expand/contract):stage 先上新 migration 時,production 的舊程式仍要能跑。
- stage 的推播走 production APNs。TestFlight 的 build 使用 production APNs;APNs 環境本來就由 app 註冊配對時帶入(`environment`),後台程式不需要另外分支。
- 後台是哪一個由 app 決定(beta build 連 stage、正式 build 連 production);主機服務照 app 傳入的 endpoint 送,不綁定。
- 兩邊的 secrets 值分開產生,尤其 `ACCESS_TOKEN_SECRET`,避免 stage 簽的權杖在 production 也有效。Apple 金鑰也分開:stage 用另一把「Purrdr Stage Key」(同時啟用 Sign in with Apple 與 APNs),`APPLE_KEY_ID`、`APNS_KEY_ID` 因此與 production 不同。

## 考慮過但不採用

- **同一個 Worker、同一個 D1,用旗標區分**:一個壞掉的 migration 或測試資料就直接影響正式會員。
- **stage 與 production 共用 D1、不同 table 前綴**:無法隔離 migration 風險,也容易寫錯查詢。
- **production 也自動部署**:後台改動(特別是 migration)的影響面太大,維持由使用者親自確認。
- **stage 用 sandbox APNs**:TestFlight 的 build 拿到的是 production 的 device token,送去 sandbox 會失敗。

## 後果

- 多一套要維護的資源與 secrets,第一次建立要使用者親自做(步驟見 `docs/backend.md`「stage 環境」);代理不碰 Cloudflare 資源與 secret。
- App Store Server Notifications 的 Production 與 Sandbox 網址可分開設:Production 維持指向 production;TestFlight 購買屬於 Sandbox,要讓 stage 收通知就把 Sandbox 網址改指 stage,不改則 stage 的訂閱狀態只靠 app 提交的簽章交易。
- 部署用的 Cloudflare API token 權限是帳號層級,技術上也能動 production;GitHub environment `stage` 要限定只有 `master` 能部署,production 的自動部署靠「workflow 沒有任何 production 指令」維持。
- `env.stage` 與頂層 vars 是兩份,可能漂移;由 node 測試把關 key 一致(值不比,因為 stage 與 production 有些值本來就可以不同)。
