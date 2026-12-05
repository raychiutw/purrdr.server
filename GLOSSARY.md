# 詞彙表

本 repo 自己定義的詞彙。其他名詞(會員、配對、通知種類等)見 app repo 的 [`GLOSSARY.md`](https://github.com/raychiutw/purrdr.ios/blob/master/GLOSSARY.md)。

## 部署環境

後台(Cloudflare Worker + D1)同時存在的兩套部署,資料互不相通。

- **production**:正式使用者連的後台。Worker `purrdr-backend`、D1 `purrdr`。由使用者手動部署。
- **stage**:TestFlight 的 beta app 連的後台,拿來在不影響正式資料的情況下先試新版。Worker `purrdr-backend-stage`、D1 `purrdr-stage`,有自己的 secrets、推播佇列與限流。合併進 `master` 後由 CI 自動部署。

兩者用同一份程式碼與同一批 migration;差別只在 `wrangler.jsonc` 的 `env.stage` 宣告的資源與 secrets。不要寫成「測試環境」或「sandbox」:測試是本機 vitest,sandbox 是 Apple 的沙盒環境,都是別的東西。stage 的推播走 production APNs(TestFlight build 用 production APNs)。

細節見 [`docs/backend.md`](docs/backend.md)「stage 環境」與 [ADR-0001](docs/adr/0001-stage-environment.md)。
