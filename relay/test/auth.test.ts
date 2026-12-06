import { generateKeyPair } from "jose";
import { afterEach, describe, expect, it, vi } from "vitest";
import { connect, DEV_1, openHost, ROOM, ticket } from "./helpers";

/// 升級連線時驗憑證(purrdr.server#77、ADR-0019):簽名、到期、發行者、對象與內容欄位;從 HTTP 入口驗證。

afterEach(() => {
  vi.restoreAllMocks();
});

async function rejected(token: string | null, status = 401, code = "invalid_relay_ticket") {
  const { response, client } = await connect(token);
  expect(client).toBeNull();
  expect(response.status).toBe(status);
  expect(((await response.json()) as { error: { code: string } }).error.code).toBe(code);
}

describe("憑證", () => {
  it("有效的主機憑證與 app 憑證都能升級成 WebSocket", async () => {
    const host = await connect(await ticket({ role: "host" }));
    const app = await connect(await ticket({ role: "app", dev: DEV_1 }));

    expect(host.response.status).toBe(101);
    expect(app.response.status).toBe(101);
  });

  it("沒帶憑證被拒", async () => {
    await rejected(null);
  });

  it("不是 Bearer 格式被拒", async () => {
    const { response } = await connect(null, { authorization: `Basic ${await ticket()}` });
    expect(response.status).toBe(401);
  });

  it("亂寫的字串被拒", async () => {
    await rejected("not-a-jwt");
  });

  it("別把金鑰簽的憑證被拒", async () => {
    const { privateKey } = await generateKeyPair("ES256");

    await rejected(await ticket({ privateKey }));
  });

  it("過期的憑證被拒;到期前一秒仍可用", async () => {
    await rejected(await ticket({ expiresIn: -1 }));

    const { response } = await connect(await ticket({ expiresIn: 1 }));
    expect(response.status).toBe(101);
  });

  it("以注入的時間判斷到期(憑證簽發後 3 分鐘就失效)", async () => {
    const token = await ticket();
    vi.spyOn(Date, "now").mockReturnValue(Date.now() + 3 * 60_000);

    await rejected(token);
  });

  it("發行者或對象不對被拒", async () => {
    await rejected(await ticket({ issuer: "someone-else" }));
    await rejected(await ticket({ audience: "another-service" }));
  });

  it("角色不是 host 或 app 被拒", async () => {
    await rejected(await ticket({ role: "admin" }));
  });

  it("房間 id、匿名 id 格式不對被拒", async () => {
    await rejected(await ticket({ room: "not-hex" }));
    await rejected(await ticket({ room: "A".repeat(32) }));
    await rejected(await ticket({ sub: "short" }));
  });

  it("app 憑證沒有裝置代號或格式不對被拒;主機憑證帶裝置代號也被拒", async () => {
    await rejected(await ticket({ role: "app", dev: null }));
    await rejected(await ticket({ role: "app", dev: "xyz" }));
    await rejected(await ticket({ role: "host", dev: DEV_1 }));
  });

  it("client 自己塞的 x-relay-* header 不會被當真:以憑證裡的角色為準", async () => {
    const host = await openHost();
    const spoof = await connect(await ticket({ role: "app", dev: DEV_1 }), { "x-relay-role": "host", "x-relay-dev": "f".repeat(64), "x-relay-room": "9".repeat(32) });

    expect(spoof.response.status).toBe(101);
    await spoof.client!.control({ type: "peer", state: "up" });
    await host.control({ type: "app", state: "up" });
    expect(host.closed).toBeNull();
  });

  it("沒要求升級的普通請求回 426", async () => {
    const { exports } = await import("cloudflare:workers");
    const response = await exports.default.fetch("https://relay.test/", { headers: { authorization: `Bearer ${await ticket()}` } });

    expect(response.status).toBe(426);
  });
});
