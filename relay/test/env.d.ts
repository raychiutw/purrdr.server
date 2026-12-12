// 只有測試環境才有的 binding(relay/vitest.config.ts 注入)。
declare namespace Cloudflare {
  interface Env {
    /** 假扮後台簽憑證用的 ES256 私鑰 PEM。 */
    TEST_RELAY_TICKET_PRIVATE_KEY: string;
    TEST_RELAY_TICKET_PUBLIC_JWK: string;
    TEST_RELAY_TICKET_PREVIOUS_PRIVATE_KEY: string;
    TEST_RELAY_TICKET_PREVIOUS_PUBLIC_JWK: string;
  }
}
