// 選用的 secret:wrangler types 只會替 secrets.required 與 vars 產生型別,所以這裡補宣告。
// 沒設定時 Google Play 綁定回 502 store_unavailable、通知回 503(Android 上線前可以不設)。
interface Env {
  /** App Store Server API 的 In-App Purchase 金鑰 .p8 的 PEM 全文(PKCS#8)。 */
  APP_STORE_API_KEY?: string;
  /** Google Play Developer API 服務帳戶金鑰(JSON 金鑰檔全文,或只放 private_key 的 PEM)。 */
  GOOGLE_PLAY_SERVICE_ACCOUNT_KEY?: string;
  /** 簽中繼憑證(ES256)的私鑰 PEM 全文(PKCS#8);中繼服務只拿公鑰驗簽。沒設定時發憑證回 503 relay_unavailable(Relay Mode 上線前可以不設)。 */
  RELAY_TICKET_PRIVATE_KEY?: string;
  /** 換簽章金鑰期間仍要列在公鑰清單的舊公鑰:SPKI PEM 字串的 JSON 陣列。新舊憑證都過期後移除。 */
  RELAY_TICKET_PREVIOUS_PUBLIC_KEYS?: string;
  /** 中繼服務回報用量時帶的共享密鑰(Bearer),至少 32 bytes 隨機值。沒設定時回報入口回 503 relay_unavailable。 */
  RELAY_REPORT_SECRET?: string;
  /** 最低中繼版本(語意化版本,#100):會員的中繼版本低於它時,憑證照發但回應標註需要更新。沒設或不合法 = 不標註。 */
  RELAY_MIN_VERSION?: string;
}
