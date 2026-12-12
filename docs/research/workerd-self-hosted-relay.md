# 研究:用 workerd 把中繼服務自架在台灣的 VM

研究日期 2026-12-12。問題:ADR-0018、ADR-0019 的中繼服務(Cloudflare Worker + SQLite-backed Durable Object)能不能用 Cloudflare 開源的 [workerd](https://github.com/cloudflare/workerd) 原樣(或小改)自架在台灣的一台 VM,達到「relay 只在台灣」。動機:Cloudflare 的 Durable Object 只能保證 eu、us、fedramp 這幾個 jurisdiction,location hint 只是建議,無法保證落在台灣。

## 結論

- **可以跑,而且幾乎不用改程式。** relay 的原始碼(`relay/src/*.ts`)一行都沒改,用 `wrangler deploy --dry-run --outdir` 打出來的 bundle 配一份 `.capnp` 設定,在 workerd 上通過本機驗證:WebSocket 兩端轉送、憑證驗章、Hibernation(DO 真的被回收再喚醒,連線不斷)、alarm、出站 fetch 回報用量、SQLite 落盤、裝置數上限、同裝置取代都正常。最新版 workerd(v1.20261210.1)甚至可以直接讀 relay 的 `wrangler.jsonc`(要先拿掉 `env` 區塊)。
- **「只在台灣」這個目標,自架本身就能達成**:資料只落在那台 VM 的磁碟,流量只經過那台機器與前面的 TLS 終結。但這是「單機、單點、實驗性儲存」的方案,可用性遠低於 Cloudflare。
- **建議不要取代、而是並存**:Cloudflare relay 保留,台灣自架當第二個端點;後台已有的 `relayUrl` 欄位是現成的切入點,但目前它是全域單一值,要依帳號指派需要改後台(見「並存架構」)。
- 風險最大的三件事:(1) workerd README 明講它不是 hardened sandbox,但 relay 跑的是自己的程式碼、不是租戶程式碼,這點風險可接受;(2) `durableObjectStorage.localDisk` 在 schema 裡標註 EXPERIMENTAL、可能不相容地改變,升級要小心;(3) 單機沒有 HA,重啟或當機會讓所有連線斷掉(ADR-0018 已接受 relay 會偶爾斷線,client 本來就會自動重連)。

## 1. relay 實際用到的 Workers/DO API

只看 `relay/src/` 的程式(`index.ts` 81 行、`room.ts` 307 行、`errors.ts`、`env.d.ts`),不含測試:

| API | 用在哪裡 |
| --- | --- |
| Worker `fetch` handler、`Request`/`Response`、`Response.json` | `index.ts:58-80`:非 WebSocket 升級回 426、缺 secret 回 503 |
| `env.ROOM.idFromName(room).get().fetch()` | `index.ts:72`:一台主機一個 DO,用房間 id 當名字 |
| `WebSocketPair`、回 `status: 101` + `webSocket` | `room.ts:133,156` |
| **Hibernation API**:`ctx.acceptWebSocket(ws, tags)`、`ctx.getWebSockets(tag)`、`webSocketMessage`/`webSocketClose`/`webSocketError` | `room.ts:136,52,165,204,214` |
| `ws.serializeAttachment` / `deserializeAttachment` | `room.ts:48,68,137,175`:每條連線的角色、裝置代號、連線 id、入站訊息數都放這裡 |
| `ctx.setWebSocketAutoResponse(new WebSocketRequestResponsePair("ping","pong"))` | `room.ts:44` |
| DO **KV 風格 storage**:`ctx.storage.get/put/delete`(沒用 `storage.sql`) | `room.ts:102,114,161,223,253,257,...`:鍵有 `meta`、`exhaustedDay`、`dirty`、`pending`、`report` |
| **Alarm**:`storage.getAlarm/setAlarm`、`alarm()` handler | `room.ts:76-81,242-269`:每分鐘彙總回報、變動後 5 秒回報 |
| 出站 `fetch` | `room.ts:275`:POST 到 `BACKEND_URL` 回報用量 |
| WebCrypto:`crypto.getRandomValues`、`crypto.randomUUID`,以及 jose 的 `importSPKI`/`jwtVerify`(ES256,底層是 `crypto.subtle`) | `room.ts:135,255`、`index.ts:19-47` |
| `env` 的 vars 與 secrets(`RELAY_TICKET_PUBLIC_KEY`、`BACKEND_URL`、`RELAY_REPORT_SECRET`) | |
| `console.log` 輸出 JSON 一行日誌 | 全部,只留聚合數字 |
| `wrangler.jsonc` 的 `observability.enabled`、`workers_dev`、`preview_urls` | 只對部署到 Cloudflare 有意義 |

**沒有用到**:`ctx.storage.sql`(雖然 migration 宣告 `new_sqlite_classes`,只是 Free 方案的要求,見 `wrangler.jsonc` 註解)、`blockConcurrencyWhile`、`ctx.waitUntil`、`DurableObjectStorage.transaction`、KV/D1/R2 binding、Cron。相容日期 `2026-10-01`,沒有額外的 compatibility flags。

## 2. workerd 對應項目逐項確認

來源版本:原始碼讀 `cloudflare/workerd` 的 `4a278a0cbb75e516dc59ab0c08f83409156e9d3b`(npm 最新 `v1.20261210.1`);PoC 主要用本機已安裝的 `workerd 1.20261023.1`(tag commit `7caf6dee5bfe9af1b7710ddf66222900007af080`),最新版另外重跑過一次。路徑都相對於 repo 根目錄。

| 項目 | 結論 | 來源 |
| --- | --- | --- |
| Durable Object namespace | 支援。`Worker.durableObjectNamespaces` 要給 `className` 與 `uniqueKey`(不要弄丟,會找不回資料) | `src/workerd/server/workerd.capnp:1207-1228` |
| 落盤 | `durableObjectStorage = (localDisk = "<disk 服務名>")`,每個 class 在該目錄下以 `uniqueKey` 建子目錄,每個物件一個 `<id>.sqlite`(加 `-wal`、`-shm`)。**schema 註明 `EXPERIMENTAL; SUBJECT TO BACKWARDS-INCOMPATIBLE CHANGE`** | `workerd.capnp:1320-1347` |
| 另一種 storage | `inMemory`(只活到行程結束,測試用)、`none` | `workerd.capnp:1324-1330` |
| SQLite-backed | workerd 所有 DO 一律以 SQLite 為底;`enableSql = true` 才會露出 `storage.sql` API。relay 只用 KV 風格 API,所以 `enableSql` 可開可不開(PoC 開了) | `workerd.capnp:1255-1261` |
| Hibernation(真的休眠,不只是相容) | 是真的:actor 閒置 10 秒關閉、「its WebSockets hibernated」、下一個請求或訊息重建;容器在沒有 client 且 70 秒沒存取後才被清掉。使用的是 `LegacyHibernationManagerImpl`(新的 `HibernationManagerImpl` 還是 `KJ_UNIMPLEMENTED` 骨架,`hibernation-manager.c++:37-46`,靠 autogate 關著) | `src/workerd/server/server/actor.rs:6-12,92-96`;`src/workerd/io/legacy-hibernation-manager.c++:156-250`;`src/workerd/io/hibernation-manager.h:15-20` |
| 自動回覆(`setWebSocketAutoResponse`) | Legacy manager 有實作 | `legacy-hibernation-manager.c++:255-268` |
| Alarm | 支援;alarm 存在 namespace 的 `_cf_ALARM` SQLite 表,重啟後還在;失敗會 backoff 重試 | `src/workerd/server/server/alarm_scheduler.rs:1-12`、`alarm_store.rs:1-25` |
| `preventEviction` | workerd 專屬旗標,可讓 DO 永遠釘在記憶體(relay 不需要,會失去 hibernation 的省記憶體效果) | `workerd.capnp:1248-1253` |
| 出站 fetch | `globalOutbound` 預設是名為 `internet` 的服務,`Network.allow` 預設只放行 `public`(連 localhost、私網都擋) | `workerd.capnp:1200-1201,1479-1494` |
| secrets | 沒有 secret store 的概念,用 `fromEnvironment` binding 讀行程環境變數;wrangler 模式用 `--env-file` | `workerd.capnp:1005-1011`、`workerd serve --help`(v1.20261210.1) |
| WebCrypto ES256 | V8 內建 WebCrypto,PoC 驗證通過 | PoC |
| 日誌 | `console.log` 寫到 stdout;`structuredLogging` 可輸出 JSON;沒有 Cloudflare observability | `workerd.capnp:88-96,530-532` |
| `blockConcurrencyWhile`、`waitUntil` | relay 沒用到,不必確認 | |
| **多個 workerd 共用同一份 DO** | 預設不行:本機 `localDisk` 是各行程自己的檔案。新版有實驗性的 **cluster mode**:多個 workerd 指向同一個 S3 相容 bucket,每個 DO 同時只有一個 leader,leader 停掉後 ~20 秒租約過期由別的實例接手;SIGTERM 時 WebSocket 會「close as it is handed off」。每個確認的寫入都要等 bucket 上傳完成 | `README.md:103-135`;`workerd.capnp:127-230,425-460` |

### 版本與 README 的警語

- workerd README 的 Security 一節:**「`workerd` is not a hardened sandbox. It isolates Workers to their configured bindings, but on its own lacks defense-in-depth against implementation bugs. Run possibly-malicious code inside a virtual machine or another secure sandbox.」**(`README.md:183-187`)。這份警語是針對「跑不信任的程式」。relay 跑的是我們自己的程式碼,不是租戶程式,風險面主要是 V8 與 workerd 本身的漏洞被 WebSocket 輸入觸發,所以仍要:跑在非 root、systemd 硬化、前面放反向代理、版本勤更新。
- README 有「Running in production」一節:官方列出 Docker(`docker.io/cloudflare/workerd`,distroless、非 root)、Kubernetes、systemd(socket activation)三種做法(`README.md:195-201`),但沒有承諾 SLA、也沒有提供 HA 以外的備份機制。
- Clustering 標為 experimental,「one cluster is one trust domain」(`README.md:103,189-190`)。支援服務表中 Workers、Durable Objects 是 Supported(`README.md:139-144`)。
- 版本號就是日期,對應最大支援的 compatibility date,「upgrading never breaks Workers configured to an earlier date」(`README.md:160-163`)。relay 的 `2026-10-01` 在 1.20261023.1 之後都支援。
- 官方範例 `samples/durable-objects-chat/config.capnp` 的註解還寫「workerd supports in-memory-only Durable Objects」,已經過時(實際有 `localDisk`),表示文件跟不上程式,以 `workerd.capnp` 為準。

## 3. PoC

位置:`/private/tmp/claude-501/s/578217686944/scratchpad/workerd-poc/`(沒有改 `purrdr.server` 的任何檔案;`node_modules` 是指向 repo 的 symlink)。不連任何雲端、不用真 secrets;金鑰是 `gen-keys.mjs` 現場產的 ES256 測試金鑰,後台用量回報端點是本機的 `mock-backend.mjs`。

做法:

1. 複製 `relay/src/` 與 `wrangler.jsonc`,`wrangler deploy --dry-run --outdir dist-wrangler` 打包(48 KB,唯一的外部 import 是 `cloudflare:workers`)。
2. 寫 `relay.capnp`:`worker` 服務(`ROOM` binding、`RELAY_TICKET_PUBLIC_KEY` 用測試公鑰、`BACKEND_URL` 與 `RELAY_REPORT_SECRET` 用 `fromEnvironment`)、`do-storage` disk 服務、`internet` 網路服務(PoC 為了連本機 mock 才放行 `local`,正式只留 `public`)、`127.0.0.1` 的 http socket;`durableObjectNamespaces = [(className = "Room", uniqueKey = ..., enableSql = true)]`、`durableObjectStorage = (localDisk = "do-storage")`。
3. `workerd serve relay.capnp` 直接啟動。
4. `client-test.mjs` 用 `ws` 套件與 jose 簽憑證,模擬 host 與 app。

結果(workerd 1.20261023.1、macOS arm64):

| 驗證項目 | 結果 |
| --- | --- |
| 啟動、DO 建立、SQLite 檔落盤(`data/purrdr-relay-room-v1/<id>.sqlite`) | 通過 |
| host 與 app 連線,雙方收到 `peer`/`app up` 通知 | 通過 |
| app → host 帶 16 位元組連線 id 前綴、host → app 依前綴轉送 | 通過 |
| `ping` 自動回 `pong` | 通過 |
| 壞憑證 401、第 4 台裝置 409 `relay_device_limit`、同裝置重連取代舊連線(關閉碼 4000) | 通過 |
| Hibernation:閒置 25 秒後,在**插樁版**(複製 bundle,在 constructor 加一行 log)看到 constructor 重跑,但兩端 WebSocket 都沒斷,之後的轉送、attachment、auto-response 仍正常 | 通過(證明真的休眠再喚醒) |
| Alarm + 出站 fetch:連線後 5 秒與每分鐘,mock 後台收到 `POST /v1/relay/usage-report`,帶 `Authorization: Bearer ...`,內容含 `messages` 與 `devices` | 通過 |
| `SIGKILL` 後重啟:alarm 還在並照常觸發回報、DO 檔案還在;client 兩端都收到 `1006` 異常關閉 | 通過,但**記憶體中的 attachment 訊息計數(最多約 60 秒)會遺失**:測試中送 7 則後被殺,重啟後的回報 `messages` 是 0 |
| `SIGTERM`:行程停止接受新連線、**但不會主動關閉既有 WebSocket**,一直等到 client 自己離開(測試中等到 client 結束才退出) | 觀察到;與 `docs/systemd.md` 的「lets open requests finish」一致。所以要靠 `TimeoutStopSec` 或之後 SIGKILL 收場 |
| 最新版 workerd 1.20261210.1 跑同一份 `.capnp` | 通過 |
| 最新版直接讀 relay 的 `wrangler.jsonc`(`workerd serve wrangler.jsonc --experimental --env-file .env`) | **刪掉 `env` 區塊後通過**,`main` 是 `src/index.ts` 時用 esbuild 現場打包(`WORKERD_ESBUILD` 指到 esbuild)。`env`(stage)區塊會報 `unknown field`;`observability`、`workers_dev`、`preview_urls` 會被忽略並警告。DO 資料存在 `purrdr-relay-Room/`。此模式下用量回報顯示 `report_failed`,推測是預設只放行 public 出站而我的 mock 在 127.0.0.1(推測,沒有另外驗證) |
| 舊版 1.20261023.1 讀 `wrangler.json` | **不支援**(把它當 capnp 解析,`Parse error`)。wrangler 模式是新版才有 |

粗略負載(**只代表這台開發機,不代表 VM**:Apple M4 10 核,client 與 workerd 同機走 loopback):500 個房間共 1000 條連線,每個 app 每秒送 1 則(約 500 則/秒)持續 30 秒,14,500 則全數送達、無錯誤,端到端 p50 35 ms、p99 148 ms、最大 160 ms;workerd RSS 建立連線後約 478 MB,休眠後回落到約 261 MB。

沒有驗證的部分見最後一節。

## 4. 自架還要補的東西

- **TLS 終結與網域**:app 與主機服務連 `wss://`,而 workerd 的 socket 可以直接 `https`(`.capnp` 的 `tls` 選項),但實務上用 Caddy 或 nginx 反向代理,由它處理 Let's Encrypt 自動換憑證,workerd 只聽 `127.0.0.1`。反向代理要放行 WebSocket 升級並把 idle timeout 設得夠長(app 與主機每 20 秒送協定 ping,ADR-0019)。需要一個台灣 IP 的網域(例如 `relay-tw.<網域>`)。
- **DO 資料落盤與備份**:DO 資料只有路由用的 `meta`、當日額度用盡標記、尚未回報的用量計數(ADR-0019:不暫存訊息、不存會員資料),量很小,損失也可接受:遺失只會讓某幾個房間的未回報計數與 `exhaustedDay` 重置。所以備份重要性低,但 `uniqueKey` 要抄下來保存。備份可用 SQLite 一致性備份(`sqlite3 .backup`)或 VM snapshot,**不要**直接複製使用中的 `.sqlite`/`-wal`。
- **重啟時 WebSocket 斷線**:行程重啟一定會斷所有連線(SIGTERM 會先等連線自己走,逾時被 SIGKILL 則是 `1006`)。ADR-0018 已經接受平台偶發回收並要求 client 自動重連與補送(#72),所以對協定是相容的。實務上更新 workerd 或重啟 VM 時,連線會在重連後恢復,中間靠 #72 的序號補送。
- **用量計數損失**:訊息計數放在記憶體中的 attachment,行程被殺會損失最多一個回報週期(約 60 秒)的計數。用量只用於額度上限,低估一分鐘可接受;若要更嚴格,要改程式把計數寫進 storage(會增加寫入)。
- **監控與日誌**:workerd 沒有 Cloudflare Dashboard 的 DO Metrics。relay 的 `console.log` JSON 會寫到 stdout,可交給 systemd journal 或 Docker 的 log driver,再用 Loki 之類彙整(只有聚合事件:`connect`、`close`、`report`、`reject`,符合 ADR-0019 不記個資)。目前連線數要自己從 `connect`/`close` 事件算,或用 `ss -s`、行程 RSS 做簡單監控。另外要探活:`curl` 一個非升級請求,預期 426。新版支援 OTLP 匯出(`OTEL_EXPORTER_OTLP_ENDPOINT`,`workerd.capnp` 的 `TracingOptions`),本研究沒有驗證。
- **更新 workerd**:npm 套件 `workerd`、官方 Docker image 與 GitHub release 都有。版本是日期,不會破壞較舊的 compatibility date,風險集中在 `localDisk` 這個實驗性格式與設定 schema。建議鎖版本、升級前在 stage VM 跑一次本 PoC 的 `client-test.mjs`,並先備份資料目錄。
- **compatibility_date 與 flags 對應**:relay 用 `2026-10-01` 且沒有 flags,直接寫進 `.capnp` 的 `compatibilityDate`。`workerd` 的版本必須 >= 該日期(1.20261023.1 之後都可以)。
- **wrangler 設定對應**:`vars` 對 `bindings = [(name, text)]`;`secrets` 對 `fromEnvironment`(再由 systemd `EnvironmentFile` 或 `LoadCredential` 提供);`durable_objects.bindings` 對 `durableObjectNamespace`;`migrations.new_sqlite_classes` 對 `durableObjectNamespaces` + `enableSql`。`observability`、`workers_dev`、`preview_urls` 沒有對應也不需要。
- **HA 與單點**:單機單行程,VM 當機就整個台灣端點掉線。要 HA 有兩條路:(a) cluster mode,但它是 experimental、需要 S3 相容 bucket(而 bucket 本身要在台灣才不破壞「只在台灣」,例如台灣機房的 MinIO 或雲端的台灣區域),每次寫入要等上傳,延遲與複雜度都上升,對 relay 這種轉送服務不划算;(b) 兩台各自獨立的 workerd,由後台決定房間在哪台(見下)。因為 relay 本質上無狀態(重連即恢復),(b) 比較實際。
- **成本與維運量**:一台小 VM 就夠(見下),主要成本是人力:OS 修補、workerd 升級、憑證、監控、備份、換版驗證。與「Cloudflare 全託管」相比是明顯增加的維運負擔,且全部落在單人團隊身上。

## 5. 單機規模估計

唯一的依據是上面那個本機實驗,**不能直接外推到 VM**:1000 條連線、約 500 則/秒的入站訊息,單一 workerd 行程記憶體約 260 到 480 MB,延遲在本機 loopback 下 p99 不到 150 ms。workerd 的 DO 是單執行緒,每個 DO(房間)各自處理,不同房間可分攤到整個行程的事件迴圈;一個 workerd 行程本身主要用到一個核心(沒有查證它是否多執行緒處理 I/O,未驗證)。

保守估計:2 vCPU、2 到 4 GB RAM 的 VM,應該足以處理數百個房間、上千條連線的規模(以記憶體為主要限制:每條連線的 buffer 加每個活躍 DO 一個 isolate 上下文)。真正要上線前,需要在目標 VM 上用 `load-test.mjs`(參數 `ROOMS`、`DUR`)拉到預期規模的數倍,並加上真實的網路延遲與 TLS 反向代理再量一次。以 ADR-0019 的額度(每位會員每日 100,000 則入站訊息)與目前還在營運者手動開通的階段來看,規模不會是問題;問題在可用性,不在吞吐量。

## 6. 並存架構:沿用後台的 `relayUrl`

我讀了 `purrdr.server` 的原始碼核對:

- `src/relay-ticket.ts:181-196` 的 `relayServiceUrl(env)` 讀環境變數 `RELAY_URL`,只收 `wss://` 加網域(可帶連接埠、不可帶路徑與帳密),合格就在 `signTicket` 回應裡加上 `relayUrl`(`relay-ticket.ts:177-178`)。app 的 `POST /v1/members/me/relay-tickets` 與主機服務的 `POST /v1/relay/host-ticket` 兩條都經過這個函式(`relay-ticket.ts:92,128`)。
- 目前 `RELAY_URL` 是 `wrangler.jsonc` 的 `vars`,**全帳號同一個值**(production `wss://purrdr-relay.lean-lean.workers.dev`,`wrangler.jsonc:34`;stage `:104`)。`docs/backend.md:430` 寫明「換網址只要改這個值並部署後台,app 不用發版」。
- 憑證格式與 relay 端的驗證(`relay/src/index.ts:10-56`):ES256、`iss=purrdr-backend`、`aud=purrdr-relay`、`sub`=匿名 id、claims `role`、`room`、`dev`,有效期 2 分鐘。**憑證沒有指名是給哪一個 relay 的**。

因此:

1. **能直接沿用 `relayUrl`**,app 與主機服務不用改(它們本來就吃後台回的網址);這是目前最小的切入點。若要「全部會員改走台灣」,只需要改 `RELAY_URL` 並部署後台,零程式改動。
2. **若要並存、依帳號或設定指派 relay,後台要改**:`relayServiceUrl(env)` 要改成吃會員(或房間)的設定,例如 `members` 加 `relay_region` 欄位(migration)、或房間層級指派,再由 `signTicket` 依該會員選 URL。可以保留 `RELAY_URL` 當預設值、`RELAY_URL_TW` 之類當第二個。這是 purrdr.server 的 migration 與 API 改動,要走正常的 grill、spec、票流程。
3. **同一個房間的主機與 app 必須拿到同一個 relay 網址**。DO 是「房間」層級的狀態,兩端若被指派到不同 relay,會互相看不到對方(兩端各自停在 `peer: down`)。由於兩條發憑證的路徑都經過同一個函式,只要「指派鍵」是房間或會員(不是每次連線隨機、也不是 app 裝置),就一致。**切換指派時有短暫分裂**:憑證 2 分鐘到期,已連線的人不受影響(ADR-0019:只在建立與重連檢查),所以變更生效是在各自下次重連時,可能出現主機仍在舊 relay、app 已在新 relay 的空窗。對策:切換只在流量低點做,或 client 在 `peer: down` 持續一段時間後重新領憑證(會拿到新的 `relayUrl`)。這屬於 #72 重連行為,需要確認 app 與主機服務是否每次重連都重領憑證與網址(本研究沒有讀 app 與主機的 repo,**未驗證**)。
4. **憑證金鑰怎麼共用**:兩個 relay 都只持有公鑰,所以最簡單的做法是**兩邊設同一把 `RELAY_TICKET_PUBLIC_KEY`**,後台只要一把私鑰 `RELAY_TICKET_PRIVATE_KEY`。公鑰單獨拿到不能做任何事(`wrangler.jsonc` 註解已寫明),所以放在台灣 VM 的設定檔沒有額外風險。取捨:同一把金鑰簽出的憑證在兩個 relay 都有效,2 分鐘內可以拿到 A 的憑證去連 B。因為憑證不綁 relay 網址,這個重放沒有越權(同一位會員、同一房間,最差只是連到另一個 relay,而那裡也只會轉送到同一個房間的 DO,對端不在線就丟棄),可以接受。若想要硬隔離,要在憑證加 `aud` 或自訂 claim(例如 `aud=purrdr-relay-tw`)並改 `relay/src/index.ts` 的 `AUDIENCE` 常數、後台的 `AUDIENCE`,或改用兩把金鑰加 `kid` 選鑰,這些都是需要改程式與部署同步的變更。
5. **用量回報**:台灣 relay 與 Cloudflare relay 都用同一個 `RELAY_REPORT_SECRET` 對同一個後台 `BACKEND_URL` 回報(`POST /v1/relay/usage-report`,`docs/backend.md:46`),後台以匿名 id 累計,所以每日額度是兩個 relay 加總,不用改。台灣 VM 的出站要能連到 Cloudflare 上的後台(這是 relay 唯一的出站依賴;「relay 只在台灣」指的是轉送與房間狀態,不是後台)。`devices`(目前連線裝置代號)是整組取代,只要同一房間只在一個 relay 上就不會互相覆蓋;若房間在切換期間同時存在於兩個 relay,後台看到的 `devices` 會互相蓋掉,影響的是 3 台裝置上限的顯示,不是安全。
6. **失敗切換**:後台目前沒有 relay 健康檢查。台灣單機掛了時,如果希望自動退回 Cloudflare,要嘛後台做探活(對 `wss` 網址發一個非升級請求看是否回 426)並動態回傳 `relayUrl`,要嘛由 app 在連不上時改走其他連線方式(ADR-0019 對 `relay_quota_exhausted` 已有「自動改走其他連線方式」的設計,但這是用量的情境)。若「只在台灣」是硬性合規要求,就**不能**自動退回 Cloudflare,台灣端點掛了就是 Relay Mode 不可用。這是產品決定,不是技術問題。

## 7. 風險彙整

| 風險 | 嚴重度 | 說明與對策 |
| --- | --- | --- |
| 單機單點、無 HA | 高 | VM 或行程掛掉整個台灣端點失效。client 自動重連與並存架構是緩解;cluster mode 是實驗性,不建議 |
| `localDisk` 標註實驗性、格式可能不相容 | 中 | 鎖 workerd 版本、升級前備份與在 stage 驗證;資料本身價值低(可重建) |
| workerd 不是 hardened sandbox | 中低 | 只跑自己的程式;非 root、systemd 硬化、前置反向代理、及時升級 |
| SIGTERM 不關閉 WebSocket,停機時間不可預期 | 中 | 設 `TimeoutStopSec`,接受停機時 `1006`;client 已會重連 |
| 用量計數在行程被殺時損失最多約 60 秒 | 低 | 只影響額度精度 |
| 憑證不綁 relay,可跨 relay 重放 | 低 | 見第 6 節第 4 點 |
| 兩端被指派到不同 relay | 中 | 指派鍵用房間或會員、切換只在重連時生效 |
| 缺少 Cloudflare 那邊的 DO Metrics 與告警 | 中 | 要自己做 journal 彙整與探活 |
| 維運負擔全在自己身上 | 中 | 先在 stage 驗證流程,評估是否值得 |
| 兩個後端程式版本不同步(Cloudflare 與台灣的 relay 程式碼版本) | 低 | 兩邊都從同一份 `relay/src` 打包,部署流程要同步 |

## 8. 建議

1. 不取代 Cloudflare,**新增台灣端點並存**。工作量:一台台灣 VM、workerd(systemd 或 Docker)、Caddy、自動換憑證、日誌彙整、備份腳本。
2. 第一階段先做**不改程式**的版本:在台灣 VM 部署,後台把 stage 環境的 `RELAY_URL` 改指向它,驗證 app 與主機服務實際連線、重連、補送(#72)與負載。這一步能回答「規模與穩定度夠不夠」。
3. 若確定要正式並存,再開 purrdr.server 的票改後台:依會員或房間指派 `relayUrl`、必要時加 relay 健康檢查;是否要把憑證綁定 relay(`aud`)視安全需求決定。
4. 若「只在台灣」是硬性要求而非偏好,要同時決定:台灣端點掛掉時是否允許退回 Cloudflare(通常不允許),以及是否需要第二台台灣 VM 做備援(兩台各自獨立,不用 cluster mode)。
5. 新版 workerd 能直接讀 `wrangler.jsonc`,日後可以把「部署到 Cloudflare」與「部署到台灣 VM」共用同一份 relay 原始碼與大部分設定,只需要為自架另外維護一份沒有 `env` 區塊的設定,或用 `.capnp`。

## 9. 沒能驗證的地方

- **沒有在真正的台灣 VM 上跑**,只在本機 macOS arm64 驗證。Linux x86_64 的記憶體、效能與 glibc 需求(`README.md` 寫 glibc 2.35 以上)沒有實測。
- **單機規模只有 1000 條連線、約 500 則/秒的本機 loopback 實驗**,沒有 TLS、沒有真實網路延遲,沒有量 CPU,沒有更高的規模。
- **沒有跑 24 小時以上的長時間穩定性測試**(記憶體洩漏、長連線)。
- **cluster mode 沒有實際測試**(需要 S3 相容 bucket),只讀了 README 與 schema 註解。
- **TLS(workerd 自己終結)、Caddy/nginx 反向代理與 systemd/Docker 部署沒有實際跑**,只引用官方文件。Docker image 的內容與 `docker/README.md` 沒有讀(sparse checkout 沒包含)。
- **第二個 SIGTERM 的行為**(`Config.shutdownDelayMs` 的說明提到「A second SIGTERM starts the drain at once」)與 drain 後 WebSocket 是否會被關閉,沒有實測;只觀察到第一次 SIGTERM 不會關閉既有連線。
- **OTLP 遙測、`structuredLogging` 的實際輸出格式**沒有驗證。
- **app 與主機服務重連時是否重領憑證與 `relayUrl`**沒有讀它們的 repo,第 6 節的切換行為是推論。
- wrangler 模式下用量回報失敗的原因(推測是預設只放行 public 出站)沒有另外驗證。
- 兩個並存 relay 同時指向同一個 DO 資料目錄會怎樣:PoC 中我誤讓兩個 workerd 行程同時開同一個 `data/` 約數秒,沒有觀察到錯誤,但這不是受支援的用法,也沒有認真測試,不應當成可行。

## 附:PoC 檔案

都在 `/private/tmp/claude-501/s/578217686944/scratchpad/workerd-poc/`:`relay.capnp`(主要設定)、`relay-instr.capnp`(插樁版)、`dist-wrangler/index.js`(wrangler 打包輸出)、`client-test.mjs`(功能驗證,`HIBERNATE=1` 加跑休眠與 alarm)、`kill-test.mjs`、`restart-test.mjs`、`load-test.mjs`、`mock-backend.mjs`、`gen-keys.mjs`、`wr-orig/`(直接讀 relay 的 `wrangler.jsonc`)。workerd 原始碼的 sparse clone 在 `/private/tmp/claude-501/s/578217686944/scratchpad/workerd-src/src`,最新版 npm 套件在 `/private/tmp/claude-501/s/578217686944/scratchpad/workerd-latest`。
