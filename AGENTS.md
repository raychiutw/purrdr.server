# purrdr.server

## Matt Pocock skill 工作流

程式變更一律走這個流程：

`/grill-with-docs → /to-spec → /to-tickets → /implement → /code-review → /pr`

1. **釐清 `/grill-with-docs`**：能從 repo 查到的自己查，確認共識後才實作。詞彙寫進 `GLOSSARY.md`；難以逆轉、缺脈絡會困惑、有真實取捨三者都成立才開 ADR。
2. **規格 `/to-spec`**：發到 GitHub Issues，標 `ready-for-agent`。
3. **拆票 `/to-tickets`**：拆成可獨立驗證的垂直切片，標明 blocking。
4. **實作 `/implement`**：在 feature branch 上以 `/tdd` 一次一個紅綠切片。整份 spec 一次做完用 `/implement-spec`。
5. **審查 `/code-review`**：Standards 與 Spec 分開列，處理完所有採納的問題。
6. **開 PR `/pr`**：不直接 commit 到 `master`。CI 通過後以 merge commit 合併，不用 squash。

- 單一 session 做得完的小功能，釐清後可以直接 `/implement`。
- 步驟 1–3 在同一個 context 完成，不中途 compact；接近上限用 `/handoff`。每個 `/implement` 用新的 context。
- production code 變更先寫失敗測試，並真的跑出紅燈、留下輸出。紀錄放 `.tdd-logs/`（不進 git），摘要寫在 PR。

### 其他入口

| 情境 | 用 |
|---|---|
| Bug、效能退化 | `/diagnosing-bugs`，先建立會變紅的指令再修 |
| 外部進來的 issue | `/triage`；`/to-tickets` 產的票不用再 triage |
| 需要跑起來才能回答的設計問題 | `/prototype` |
| 大到一個 session 裝不下、方向未明 | `/wayfinder`，產出決策後交給 `/to-spec` |
| 模組介面、架構 | `/codebase-design` |
| 詞彙、ADR | `/domain-modeling` |
| 不確定用哪個 | `/ask-matt` |

### 哪些 skill 可以自主呼叫

- **只能由擁有者輸入 `/name`**：`ask-matt`、`grill-with-docs`、`grill-me`、`to-spec`、`to-tickets`、`implement`、`implement-spec`、`triage`、`wayfinder`、`improve-codebase-architecture`、`handoff`、`retro`、`setup-matt-pocock-skills`、`teach`。
- **agent 可自主呼叫**：`tdd`、`code-review`、`diagnosing-bugs`、`domain-modeling`、`codebase-design`、`prototype`、`research`、`grilling`、`pr`、`wizard`、`writing-for-agents`。
- 沒出現在 session 的 skill 清單不代表沒安裝。Codex 裝在 `~/.agents/skills/`，Claude Code 裝在 `~/.claude/plugins/cache/`。

### 設定

- **Issue tracker**：GitHub Issues（`raychiutw/purrdr.server`），用 `gh` 操作。
- **Triage labels**：`needs-triage`、`needs-info`、`ready-for-agent`、`ready-for-human`、`wontfix`。
- **Domain docs**：single-context，根目錄 `GLOSSARY.md` 與 `docs/adr/`。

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
- 版號放 `package.json`，用 `npm version <新版本> --no-git-tag-version` 連 `package-lock.json` 一起改；同一個 PR 在 `CHANGELOG.md` 加 `## <版號>` 段落。
- 合併進 `master` 且版號有變時，`release.yml` 自動建立 `v<版號>` tag 與 GitHub Release。
- Release 不部署。production 由使用者手動部署，agent 不執行 deploy、migration `--remote` 或 `wrangler secret`（含 `--env stage`）。
