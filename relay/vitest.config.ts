import { generateKeyPairSync, randomBytes } from "node:crypto";
import { cloudflareTest } from "@cloudflare/vitest-plugin";
import { defineConfig } from "vitest/config";

/// 中繼服務的測試金鑰:每次執行重新產生,用來假扮後台簽憑證;絕不使用真的簽章金鑰。
export default defineConfig({
  root: import.meta.dirname,
  plugins: [
    cloudflareTest(() => {
      const keys = generateKeyPairSync("ec", { namedCurve: "P-256" });
      return {
        wrangler: { configPath: "./wrangler.jsonc" },
        miniflare: {
          bindings: {
            RELAY_TICKET_PUBLIC_KEY: keys.publicKey.export({ format: "pem", type: "spki" }).toString(),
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
