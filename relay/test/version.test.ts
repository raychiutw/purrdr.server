import { exports } from "cloudflare:workers";
import { describe, expect, it } from "vitest";
import { connect } from "./helpers";

/// 版本查詢端點(purrdr.server#97):App 用它判斷已部署的中繼要不要更新;不需要憑證,也不是 WebSocket。

describe("版本查詢", () => {
  it("GET /version 回傳打包時寫入的中繼版本", async () => {
    const response = await exports.default.fetch("https://relay.test/version");

    expect(response.status).toBe(200);
    const body = (await response.json()) as { version: string };
    expect(body.version).toMatch(/^\d+\.\d+\.\d+$/);
  });

  it("不需要憑證,且帶 no-store 避免 App 讀到舊快取", async () => {
    const response = await exports.default.fetch("https://relay.test/version");

    expect(response.headers.get("cache-control")).toBe("no-store");
  });

  it("只接受 GET", async () => {
    const response = await exports.default.fetch("https://relay.test/version", { method: "POST" });

    expect(response.status).toBe(405);
  });

  it("其他路徑的普通請求仍回 426", async () => {
    const response = await exports.default.fetch("https://relay.test/");

    expect(response.status).toBe(426);
  });

  it("WebSocket 升級不受版本端點影響", async () => {
    const { response } = await connect(null);

    expect(response.status).toBe(401);
  });
});
