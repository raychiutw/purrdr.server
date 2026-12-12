// 只有測試環境才有的 binding(vitest.config.ts 注入)。
declare namespace Cloudflare {
  interface Env {
    TEST_MIGRATIONS: import("cloudflare:test").D1Migration[];
    /** 假 Apple 簽 ID token 用的 RSA 私鑰(JWK JSON)。 */
    TEST_APPLE_ID_TOKEN_KEY: string;
    /** 假 Google 簽 ID token 用的 RSA 私鑰(JWK JSON)。 */
    TEST_GOOGLE_ID_TOKEN_KEY: string;
    /** 測試用 Sign in with Apple 私鑰的公鑰(JWK JSON),假 Apple token 端點用來驗 client secret。 */
    TEST_APPLE_CLIENT_SECRET_PUBLIC_JWK: string;
    /** 測試用 App Store 根憑證的私鑰(JWK JSON);公開的憑證在 `APPLE_ROOT_CERTIFICATES`。 */
    TEST_APP_STORE_ROOT_KEY: string;
    /** 測試用 APNs 驗證金鑰的公鑰(JWK JSON),假 APNs 端點用來驗 provider token。 */
    TEST_APNS_PUBLIC_JWK: string;
    /** 測試用 App Store Server API 金鑰的公鑰(JWK JSON),假 App Store Server API 用來驗 JWT。 */
    TEST_APP_STORE_API_PUBLIC_JWK: string;
    /** 測試用 Google Play 服務帳戶金鑰的公鑰(JWK JSON),假 Google token 端點用來驗 assertion。 */
    TEST_GOOGLE_PLAY_PUBLIC_JWK: string;
    /** 測試用中繼憑證金鑰的公鑰(JWK JSON),測試用它驗證後台簽出的憑證(模擬中繼服務)。 */
    TEST_RELAY_TICKET_PUBLIC_JWK: string;
    /** 中繼憑證簽章私鑰(選用 secret;測試時由 vitest.config.ts 注入,個別測試可暫時清掉驗證 503)。 */
    RELAY_TICKET_PRIVATE_KEY?: string;
    /** 中繼服務回報用量的共享密鑰(選用 secret;測試時由 vitest.config.ts 注入,個別測試可暫時清掉驗證 503)。 */
    RELAY_REPORT_SECRET?: string;
    /** 最低中繼版本(選用;個別測試可暫時設定,#100)。 */
    RELAY_MIN_VERSION?: string;
  }
}
