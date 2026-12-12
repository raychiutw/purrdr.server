import { generateKeyPairSync, randomBytes } from "node:crypto";
import { cloudflareTest } from "@cloudflare/vitest-plugin";
import { defineConfig } from "vitest/config";

/// 中繼服務的測試金鑰:每次執行重新產生,用來假扮後台簽憑證;絕不使用真的簽章金鑰。
export default defineConfig({
  root: import.meta.dirname,
  plugins: [
    cloudflareTest(() => {
      const keys = generateKeyPairSync("ec", { namedCurve: "P-256" });
      const previousKeys = generateKeyPairSync("ec", { namedCurve: "P-256" });
      const publicJwk = (pair: typeof keys, kid: string) => JSON.stringify({ ...pair.publicKey.export({ format: "jwk" }), kid, alg: "ES256", use: "sig" });
      return {
        wrangler: { configPath: "./wrangler.jsonc" },
        miniflare: {
          bindings: {
            TEST_RELAY_TICKET_PUBLIC_JWK: publicJwk(keys, "test-key-current"),
            TEST_RELAY_TICKET_PREVIOUS_PRIVATE_KEY: previousKeys.privateKey.export({ format: "pem", type: "pkcs8" }).toString(),
            TEST_RELAY_TICKET_PREVIOUS_PUBLIC_JWK: publicJwk(previousKeys, "test-key-previous"),
            TEST_RELAY_TICKET_PRIVATE_KEY: keys.privateKey.export({ format: "pem", type: "pkcs8" }).toString(),
            BACKEND_URL: "https://backend.test",
            RELAY_REPORT_SECRET: randomBytes(32).toString("base64url"),
          },
        },
      };
    }),
  ],
  test: {
    testTimeout: 20_000,
    include: ["test/**/*.test.ts"],
    setupFiles: ["./test/setup.ts"],
  },
});
