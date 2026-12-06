/// 以 `wrangler secret put` 設定的值:沒設時中繼服務不收連線(503),所以不在 wrangler.jsonc 的必要 secrets 清單裡。
/// 兩處都要宣告:全域 `Env`(Worker 與 Durable Object 的 `env`)與 `Cloudflare.Env`(`cloudflare:workers` 匯出的 `env`)。
interface Env {
  /** 後台網址(用量回報的目的地)。 */
  BACKEND_URL?: string;
  /** 用量回報密鑰(Bearer),與後台的 RELAY_REPORT_SECRET 同一把。 */
  RELAY_REPORT_SECRET?: string;
}
declare namespace Cloudflare {
  interface Env {
    BACKEND_URL?: string;
    RELAY_REPORT_SECRET?: string;
  }
}
