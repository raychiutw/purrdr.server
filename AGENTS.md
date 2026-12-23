# AGENTS.md

## 專案性質

Purrdr 的後台：Cloudflare Worker + D1,負責會員登入、訂閱權限、推播轉送與主機同步(聊天與終端機不經過這裡)。從 app repo [`raychiutw/purrdr.ios`](https://github.com/raychiutw/purrdr.ios) 的 `backend/` 抽出(保留歷史),**公開 repo**。API、資料表與上線前設定見 [`docs/backend.md`](docs/backend.md)(`README.md` 只給第一次看到這個 repo 的人讀用途)。

三個 repo(app、host、server)各自定義自己的詞彙與 ADR、各自編號;跨 repo 引用 ADR 一律寫成 `<repo>#ADR-<編號>`(例如 `purrdr.ios#ADR-0004`),本 repo 的 ADR 不加前綴。
- 詞彙 [`GLOSSARY.md`](GLOSSARY.md):後台自己的名詞(Purrdr 後台、推播配對、主機在線狀態、通知種類、通知裝置、會員、訂閱、部署環境)。app 的名詞見 app repo 的 [`GLOSSARY.md`](https://github.com/raychiutw/purrdr.ios/blob/master/GLOSSARY.md)
- 決策 [`docs/adr/`](docs/adr):0001 stage 環境、0007 會員與訂閱、0016 推播主機名稱與通知種類、0017 主機在線心跳、0018 Relay 用 Durable Object、0019 中繼服務的存取控制與用量、0020 新裝置核准推播是帳號層級;新的 ADR 接下一個號(目前 0021)。app 的決策見 [`purrdr.ios/docs/adr/`](https://github.com/raychiutw/purrdr.ios/tree/master/docs/adr)(推播 `purrdr.ios#ADR-0004`、改名 `purrdr.ios#ADR-0009`)
- 後台的 issue 與 spec 開在本 repo 的 GitHub Issues。引用 app repo 的 issue 一律寫成 `raychiutw/purrdr.ios#<數字>`;抽出前的舊 commit 寫的 `#<數字>` 指 app repo。
- 主機端(主機服務、主機外掛)在 [`raychiutw/purrdr.host`](https://github.com/raychiutw/purrdr.host)。

`relay/` 是獨立的中繼服務 Worker(ADR-0018、ADR-0019),有自己的 `wrangler.jsonc`、型別與 vitest 設定;細節見 [`docs/backend.md`](docs/backend.md)「中繼服務」。

## 技術棧

TypeScript、Cloudflare Workers、D1(`migrations/`)、`jose`;測試用 vitest + `@cloudflare/vitest-plugin`(Workers 本機測試環境與本機 D1)。

## 常用指令

```bash
npm ci
npm run typecheck   # tsc + 檢查 worker-configuration.d.ts 是否與 wrangler.jsonc 一致(含 relay/)
npm test            # vitest run(含 relay/);不連 Cloudflare、不連 Apple／Google、不用真金鑰
npm run types       # 改了 wrangler.jsonc 之後重新產生 worker-configuration.d.ts(relay/ 的用 npm run types:relay)
```

CI(`.github/workflows/ci.yml`,PR 與推到 `master`):`npm ci`、`npm run typecheck`、`npm test`。actions 一律 pin 到 commit SHA。

## 部署

**後台由使用者手動部署**(`npx wrangler d1 migrations apply purrdr --remote`、`npx wrangler deploy`),不會跟著 app 發布上線，Release 也不部署。**stage 環境例外**:合併進 `master` 後 CI(`.github/workflows/deploy-stage.yml`)自動對 stage 套 migration 並部署,見 [`docs/backend.md`](docs/backend.md)「stage 環境」與 [ADR-0001](docs/adr/0001-stage-environment.md);production 一律不自動。Agent 不要執行 deploy、migration `--remote` 或 `wrangler secret`(含 `--env stage`)。

## 版號規則

格式是 `主版.次版.修訂`（`x.y.z`）。purrdr 四個 repo（ios、host、server、desktop）各自獨立編號，不必相同。

| 遞增 | 什麼時候 |
|---|---|
| 主版 `x` | 舊版不能再用，或產品大改版。由擁有者決定 |
| 次版 `y` | 新功能，或使用者明顯感覺得到的改變；修訂歸零 |
| 修訂 `z` | 修正問題、小幅調整 |

- 一版有多項改動時，取最高的一級。
- 版號只增不減，發過的不重用。
- 只改文件或 CI、使用者不受影響時，不遞增版號。
- 功能 PR 不改版號；發版 PR 集中改版號與 CHANGELOG。只有一個 PR 的版本可以直接在那個 PR 改。
- CHANGELOG 用一般使用者看得懂的白話寫，不寫內部實作、協定名稱或 issue 編號。
- 要改的檔案與發行流程見下面「版本與 Release」。

## 版本與 Release

- 版本號放 `package.json` 的 `version`(語意化版本,起點 `0.1.0`)。`CHANGELOG.md` 每版一段 `## <版本>`,用一般使用者看得懂的白話寫這版改了什麼,不寫內部實作、協定名稱或 issue 編號。
- 要發行一版:開 PR 把 `package.json` 的版本號升上去(`npm version <新版本> --no-git-tag-version`,連 `package-lock.json` 一起改),同一個 PR 在 `CHANGELOG.md` 加上那個版本的段落。PR CI 的「版本說明」會檢查目前版本在 `CHANGELOG.md` 有對應段落,沒有就失敗。
- PR 合併進 `master` 且版本號有變時,`.github/workflows/release.yml` 自動打 tag `v<版本>` 並建立 GitHub Release,說明是「## 本版更新」接 `CHANGELOG.md` 那一段(沒有對應段落只警告,不擋發行)。也可手動觸發(`gh workflow run release.yml --ref master`),但同一版本的 Release 已存在時會失敗、不覆蓋。維護分支 `release/*`(例如 0.55.x 的修正)同樣會發行,但該 Release 不標為最新;其他分支不能發行。判斷邏輯在 `scripts/release-decision.sh`,測試在 `scripts/tests/`(`npm test` 會一併跑)。
- **Release 不部署**:不執行 migration、不上傳 Worker、不碰 secret。部署仍由使用者手動(見「部署」)。
- 還沒有版本機制之前部署過的內容不補 tag;`0.1.0` 的說明涵蓋到這個版本為止的全部功能。

## 規範

- **公開 repo,機密不進 repo。** `wrangler.jsonc` 的 `vars` 只放識別碼(bundle id、Apple Team ID、各 Key ID、Google client ID、Apple 根憑證、App Store ID),這些在 app 或 Apple 端本來就看得到,單獨拿到不能做任何事,所以可以公開。私鑰、`.p8`、簽章密鑰與 token 一律用 `wrangler secret put`(由使用者執行),不寫進程式、測試、文件或 commit message;`.dev.vars`、`.env` 已被 `.gitignore` 擋住。測試用的金鑰由 `vitest.config.ts` 每次現場產生,不使用真的 Apple／Google 金鑰。

- `if`／`else`／`for`／`while` 一律加大括號，單行本體也不省略。

- 新增的會員資料表一律 `REFERENCES members(id) ON DELETE CASCADE`;API 與 app 的對應改動(例如主機同步欄位)要兩個 repo 一起改。

## 開發流程

- 走 Matt Pocock skill 工作流:`/grill-with-docs` → `/to-spec` → `/to-tickets` → `/implement`。
- TDD:production code 變更先寫失敗測試，並真的跑出紅燈、留下輸出;紀錄放 `.tdd-logs/`(不進 git),摘要寫在 PR。
- 不直接 commit 到 `master`:開 feature branch,push 後開 PR,CI 全綠後以 **merge commit** 合併(不 squash)。
- 文件、註解、commit message 用繁體中文(台灣用語),技術名詞保留英文。
