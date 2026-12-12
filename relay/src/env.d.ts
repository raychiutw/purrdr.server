/// 部署時以 plain_text binding 帶入(ADR-0021):沒設時中繼服務不收連線(503)。
/// 兩處都要宣告:全域 `Env`(Worker 與 Durable Object 的 `env`)與 `Cloudflare.Env`(`cloudflare:workers` 匯出的 `env`)。
interface Env {
  /** 後台網址(抓憑證公鑰清單的來源)。 */
  BACKEND_URL?: string;
}
declare namespace Cloudflare {
  interface Env {
    BACKEND_URL?: string;
  }
}
