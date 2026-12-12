import { exports } from "cloudflare:workers";
import { describe, expect, it } from "vitest";
import { connectApp } from "./helpers";

/// 版本查詢端點(purrdr.server#97):App 用它判斷已部署的中繼要不要更新;不需要金鑰,也不是 WebSocket。

describe("版本查詢", () => {
  it("GET /version 回傳打包時寫入的中繼版本", async () => {
    const response = await exports.default.fetch("https://relay.test/version");

    expect(response.status).toBe(200);
    const body = (await response.json()) as { version: string };
    expect(body.version).toMatch(/^\d+\.\d+\.\d+$/);
  });

  it("不需要金鑰,且帶 no-store 避免 App 讀到舊快取", async () => {
    const response = await exports.default.fetch("https://relay.test/version");

    expect(response.headers.get("cache-control")).toBe("no-store");
  });

  it("只接受 GET", async () => {
    const response = await exports.default.fetch("https://relay.test/version", { method: "POST" });

    expect(response.status).toBe(405);
  });

  it("其他路徑的普通請求回 404", async () => {
    const response = await exports.default.fetch("https://relay.test/");

    expect(response.status).toBe(404);
  });

  it("WebSocket 升級不受版本端點影響", async () => {
    const { response } = await connectApp(null);

    expect(response.status).toBe(401);
  });
});
