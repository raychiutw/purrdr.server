import { afterEach, describe, expect, it, vi } from "vitest";
import { APP_KEY_1, APP_KEY_2, connectApp, connectHost, devices, errorCode, HOST_KEY, keyOf, openApp, openHost, OTHER_HOST_KEY, OTHER_ROOM, PAIRING_KEY, PAIRING_KEY_2, publishKeys, ROOM, startRoom } from "./helpers";
import { exports } from "cloudflare:workers";

/// 房間金鑰驗證(ADR-0032):主機出示主機中繼金鑰、app 出示 app 金鑰,清單由主機推送。

afterEach(() => {
  vi.restoreAllMocks();
});

async function expectUnauthorized(upgrade: ReturnType<typeof connectApp>) {
  const { response, client } = await upgrade;
  expect(client).toBeNull();
  expect(response.status).toBe(401);
  expect(await errorCode(response)).toBe("relay_unauthorized");
}

describe("主機連線", () => {
  it("出示合格的主機中繼金鑰就升級成功", async () => {
    const { response } = await connectHost(HOST_KEY);

    expect(response.status).toBe(101);
  });

  it.each([
    ["沒帶 header", null],
    ["長度不足", "ab".repeat(31)],
    ["含大寫", "AB".repeat(32)],
    ["不是 hex", "zz".repeat(32)],
  ])("金鑰格式不對(%s)回 401 relay_unauthorized", async (_label, key) => {
    await expectUnauthorized(connectHost(key));
  });

  it("不是 WebSocket 升級回 426 upgrade_required", async () => {
    const response = await exports.default.fetch("https://relay.test/v1/host", { headers: { "purrdr-relay-key": HOST_KEY } });

    expect(response.status).toBe(426);
    expect(await errorCode(response)).toBe("upgrade_required");
  });

  it("其他路徑回 404 not_found", async () => {
    for (const path of ["/", "/v1/other", "/v1/relay/jwks"]) {
      const response = await exports.default.fetch(`https://relay.test${path}`, { headers: { upgrade: "websocket" } });
      expect(response.status).toBe(404);
      expect(await errorCode(response)).toBe("not_found");
    }
  });

  it("房間 id 是主機中繼金鑰的雜湊:不同主機金鑰是不同房間", async () => {
    const host = await startRoom(devices(APP_KEY_1));
    const otherHost = await openHost(OTHER_HOST_KEY);
    await publishKeys(otherHost, devices(APP_KEY_2));

    const app = await openApp(APP_KEY_1, ROOM);
    await host.control({ type: "app", state: "up" });
    await app.control({ type: "peer", state: "up" });
    await expectUnauthorized(connectApp(APP_KEY_1, OTHER_ROOM));
    await expectUnauthorized(connectApp(APP_KEY_2, ROOM));
  });
});

describe("app 連線", () => {
  it("清單上的 app 金鑰放行,主機收到帶 scope device 的 app up", async () => {
    const host = await startRoom(devices(APP_KEY_1));

    await openApp(APP_KEY_1);

    const up = await host.control({ type: "app", state: "up" });
    expect(up.scope).toBe("device");
    expect(up.id).toMatch(/^[0-9a-f]{32}$/);
  });

  it("房間還沒收到清單(主機從沒送過)一律 401", async () => {
    await expectUnauthorized(connectApp(APP_KEY_1));
  });

  it("金鑰不在清單上回 401,與格式錯誤、缺 header、房間不對是同一個回應", async () => {
    await startRoom(devices(APP_KEY_1));
    const bodies: string[] = [];
    for (const attempt of [connectApp(APP_KEY_2), connectApp("xyz"), connectApp(null), connectApp(APP_KEY_1, null), connectApp(APP_KEY_1, "not-a-room"), connectApp(APP_KEY_1, OTHER_ROOM)]) {
      const { response, client } = await attempt;
      expect(client).toBeNull();
      expect(response.status).toBe(401);
      bodies.push(JSON.stringify(await response.json()));
    }
    expect(new Set(bodies).size).toBe(1);
  });

  it("不是 WebSocket 升級回 426", async () => {
    const response = await exports.default.fetch("https://relay.test/v1/app", { headers: { "purrdr-room": ROOM, "purrdr-relay-key": APP_KEY_1 } });

    expect(response.status).toBe(426);
  });

  it("主機離線後,app 仍可依房間存的清單進房間,並收到 peer down", async () => {
    const host = await startRoom(devices(APP_KEY_1));
    host.ws.close(1000, "bye");
    await host.waitClosed();

    const app = await openApp(APP_KEY_1);

    await app.control({ type: "peer", state: "down" });
  });
});

describe("清單更新", () => {
  it("回覆 applied 與筆數;整份取代舊清單", async () => {
    const host = await startRoom(devices(APP_KEY_1));

    await publishKeys(host, devices(APP_KEY_2));

    await expectUnauthorized(connectApp(APP_KEY_1));
    expect((await connectApp(APP_KEY_2)).response.status).toBe(101);
  });

  it("空清單合法:之後誰都進不來", async () => {
    const host = await startRoom(devices(APP_KEY_1));

    await publishKeys(host, []);

    await expectUnauthorized(connectApp(APP_KEY_1));
  });

  it("device 金鑰被移除:用它的連線立即以 4001 關閉,主機收到 app down,之後的連線 401", async () => {
    const host = await startRoom(devices(APP_KEY_1, APP_KEY_2));
    const revoked = await openApp(APP_KEY_1);
    const kept = await openApp(APP_KEY_2);
    const revokedUp = await host.until(() => host.controls().find((c) => c.type === "app" && c.state === "up"), "first up");

    await publishKeys(host, devices(APP_KEY_2));

    expect((await revoked.waitClosed()).code).toBe(4001);
    await host.control({ type: "app", state: "down", id: revokedUp.id });
    expect(kept.closed).toBeNull();
    await expectUnauthorized(connectApp(APP_KEY_1));
  });

  it("pairing 金鑰被移除:已連著的配對連線不斷(核准事件還要送達),新的連線被擋", async () => {
    const host = await startRoom([{ key: PAIRING_KEY, scope: "pairing" }]);
    const pairing = await openApp(PAIRING_KEY);
    const up = await host.control({ type: "app", state: "up" });
    expect(up.scope).toBe("pairing");

    await publishKeys(host, []);

    await pairing.quiet(100);
    expect(pairing.closed).toBeNull();
    await expectUnauthorized(connectApp(PAIRING_KEY));
  });

  it("配對用金鑰 5 分鐘後不再放行新連線;之後的清單再帶同一個雜湊也不延長", async () => {
    const start = Date.now();
    const clock = vi.spyOn(Date, "now").mockReturnValue(start);
    const host = await startRoom([{ key: PAIRING_KEY, scope: "pairing" }]);
    clock.mockReturnValue(start + 4 * 60_000);
    await publishKeys(host, [{ key: PAIRING_KEY, scope: "pairing" }]);
    expect((await connectApp(PAIRING_KEY)).response.status).toBe(101);

    clock.mockReturnValue(start + 5 * 60_000 + 1_000);

    await expectUnauthorized(connectApp(PAIRING_KEY));
    // 同一把重新出現在清單裡也沒用,另一把新的配對金鑰才有自己的 5 分鐘。
    await publishKeys(host, [{ key: PAIRING_KEY, scope: "pairing" }, { key: PAIRING_KEY_2, scope: "pairing" }]);
    await expectUnauthorized(connectApp(PAIRING_KEY));
    expect((await connectApp(PAIRING_KEY_2)).response.status).toBe(101);
  });

  it("配對用金鑰被移出清單再加回:仍以第一次收到的時間到期", async () => {
    const start = Date.now();
    const clock = vi.spyOn(Date, "now").mockReturnValue(start);
    const host = await startRoom([{ key: PAIRING_KEY, scope: "pairing" }]);
    clock.mockReturnValue(start + 3 * 60_000);
    await publishKeys(host, []);
    clock.mockReturnValue(start + 4 * 60_000);
    await publishKeys(host, [{ key: PAIRING_KEY, scope: "pairing" }]);

    clock.mockReturnValue(start + 5 * 60_000 + 1_000);

    await expectUnauthorized(connectApp(PAIRING_KEY));
  });

  it("配對用金鑰過期後被移出清單、之後再加回:仍視為過期", async () => {
    const start = Date.now();
    const clock = vi.spyOn(Date, "now").mockReturnValue(start);
    const host = await startRoom([{ key: PAIRING_KEY, scope: "pairing" }]);
    clock.mockReturnValue(start + 10 * 60_000);
    await publishKeys(host, []);
    await publishKeys(host, [{ key: PAIRING_KEY, scope: "pairing" }]);

    await expectUnauthorized(connectApp(PAIRING_KEY));
  });

  it("過期的配對金鑰已連著的連線不受影響", async () => {
    const start = Date.now();
    const clock = vi.spyOn(Date, "now").mockReturnValue(start);
    const host = await startRoom([{ key: PAIRING_KEY, scope: "pairing" }]);
    const pairing = await openApp(PAIRING_KEY);

    clock.mockReturnValue(start + 6 * 60_000);
    await publishKeys(host, [{ key: PAIRING_KEY, scope: "pairing" }]);

    await pairing.quiet(100);
    expect(pairing.closed).toBeNull();
  });

  const validKey = { hash: "ab".repeat(32), scope: "device" };
  it.each([
    ["雜湊重複", { type: "app_keys", v: 1, keys: [validKey, validKey] }],
    ["雜湊格式不對", { type: "app_keys", v: 1, keys: [{ hash: "ABC", scope: "device" }] }],
    ["含大寫", { type: "app_keys", v: 1, keys: [{ hash: "AB".repeat(32), scope: "device" }] }],
    ["scope 不認得", { type: "app_keys", v: 1, keys: [{ hash: "ab".repeat(32), scope: "admin" }] }],
    ["v 不是 1", { type: "app_keys", v: 2, keys: [] }],
    ["keys 不是陣列", { type: "app_keys", v: 1, keys: "x" }],
    ["超過 256 筆", { type: "app_keys", v: 1, keys: Array.from({ length: 257 }, (_, index) => ({ hash: index.toString(16).padStart(64, "0"), scope: "device" })) }],
  ])("整份拒絕、保留舊清單:%s", async (_label, message) => {
    const host = await startRoom(devices(APP_KEY_1));

    host.send(JSON.stringify(message));

    await host.control({ type: "app_keys", state: "rejected" });
    expect((await connectApp(APP_KEY_1)).response.status).toBe(101);
    expect(host.closed).toBeNull();
  });

  it("訊息超過 32 KiB 或不是合法 JSON:拒絕、保留舊清單", async () => {
    const host = await startRoom(devices(APP_KEY_1));

    host.send("{not json");
    await host.until(() => (host.controls().filter((c) => c.state === "rejected").length === 1 ? true : null), "first reject");
    host.send(JSON.stringify({ type: "app_keys", v: 1, keys: [], padding: "x".repeat(33 * 1024) }));
    await host.until(() => (host.controls().filter((c) => c.state === "rejected").length === 2 ? true : null), "second reject");

    expect((await connectApp(APP_KEY_1)).response.status).toBe(101);
  });

  it("其他 type 的文字訊息忽略,不關連線也不回覆", async () => {
    const host = await startRoom(devices(APP_KEY_1));
    const repliesBefore = host.controls().length;

    host.send(JSON.stringify({ type: "something_else" }));
    await host.quiet(80);

    expect(host.closed).toBeNull();
    expect(host.controls()).toHaveLength(repliesBefore);
  });

  it("新的主機連線取代舊的,清單仍保留", async () => {
    await startRoom(devices(APP_KEY_1));
    await openHost();

    expect((await connectApp(APP_KEY_1)).response.status).toBe(101);
  });

  it("不同金鑰各自獨立:另一個金鑰不會因為清單裡別人的金鑰被放行", async () => {
    await startRoom(devices(APP_KEY_1));

    await expectUnauthorized(connectApp(keyOf("e9")));
  });
});
