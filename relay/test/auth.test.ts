import { env } from "cloudflare:workers";
import { generateKeyPair } from "jose";
import { afterEach, describe, expect, it, vi } from "vitest";
import { backend, connect, CURRENT_KID, DEV_1, jwksCacheExpired, openHost, PREVIOUS_KID, previousKeyOptions, ROOM, ticket } from "./helpers";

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

describe("公鑰清單(purrdr.server#96)", () => {
  it("清單有快取:連續多次連線只抓一次清單", async () => {
    jwksCacheExpired();

    for (let attempt = 0; attempt < 3; attempt += 1) {
      const { response } = await connect(await ticket({ room: `${attempt}`.repeat(32) }));
      expect(response.status).toBe(101);
    }

    expect(backend.jwksCalls).toBe(1);
  });

  it("快取過期後重新抓清單", async () => {
    jwksCacheExpired(10);
    await connect(await ticket());
    jwksCacheExpired(16);

    await connect(await ticket());

    expect(backend.jwksCalls).toBe(2);
  });

  it("換金鑰期間:清單同時列出新舊金鑰,新舊金鑰簽的憑證都能通過", async () => {
    jwksCacheExpired();
    backend.jwksKeys = [JSON.parse(env.TEST_RELAY_TICKET_PUBLIC_JWK), JSON.parse(env.TEST_RELAY_TICKET_PREVIOUS_PUBLIC_JWK)];

    const fresh = await connect(await ticket({ room: "3".repeat(32) }));
    const old = await connect(await ticket({ room: "4".repeat(32), ...(await previousKeyOptions()) }));

    expect(fresh.response.status).toBe(101);
    expect(old.response.status).toBe(101);
  });

  it("快取還沒過期時遇到新的 kid:重新抓清單後通過(後台剛換金鑰)", async () => {
    jwksCacheExpired(10);
    await connect(await ticket());
    expect(backend.jwksCalls).toBe(1);
    backend.jwksKeys = [JSON.parse(env.TEST_RELAY_TICKET_PUBLIC_JWK), JSON.parse(env.TEST_RELAY_TICKET_PREVIOUS_PUBLIC_JWK)];
    jwksCacheExpired(10.6);

    const { response } = await connect(await ticket({ ...(await previousKeyOptions()) }));

    expect(response.status).toBe(101);
    expect(backend.jwksCalls).toBe(2);
  });

  it("清單裡沒有的 kid 被拒,而且短時間內不會因此反覆抓清單", async () => {
    jwksCacheExpired(10);
    await connect(await ticket());
    expect(backend.jwksCalls).toBe(1);

    await rejected(await ticket({ kid: "unknown-kid" }));
    await rejected(await ticket({ kid: "unknown-kid" }));

    expect(backend.jwksCalls).toBe(1);
  });

  it("沒有 kid 的憑證被拒", async () => {
    await rejected(await ticket({ kid: null }));
  });

  it("kid 對得上但簽章不是那把金鑰簽的被拒", async () => {
    const { privateKey } = await generateKeyPair("ES256");

    await rejected(await ticket({ privateKey, kid: CURRENT_KID }));
    await rejected(await ticket({ ...(await previousKeyOptions()), kid: CURRENT_KID }));
  });

  it("清單沒列出舊金鑰時,舊金鑰簽的憑證被拒", async () => {
    jwksCacheExpired(10);
    backend.jwksKeys = [JSON.parse(env.TEST_RELAY_TICKET_PUBLIC_JWK)];

    await rejected(await ticket({ ...(await previousKeyOptions()) }));
    expect(PREVIOUS_KID).not.toBe(CURRENT_KID);
  });

  it("後台連不上又沒有快取:回 503 relay_unavailable", async () => {
    jwksCacheExpired(120);
    backend.jwksStatus = 500;

    await rejected(await ticket(), 503, "relay_unavailable");
  });

  it("後台連不上但有舊快取:繼續用舊清單驗證", async () => {
    jwksCacheExpired(10);
    await connect(await ticket());
    backend.jwksStatus = 500;
    jwksCacheExpired(16);

    const { response } = await connect(await ticket({ room: "5".repeat(32) }));

    expect(response.status).toBe(101);
  });
});
