import { evictDurableObject, runDurableObjectAlarm, runInDurableObject } from "cloudflare:test";
import { env } from "cloudflare:workers";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { bytes, connect, DEV_1, DEV_2, FakeBackend, openApp, openHost, ROOM, roomStub, SUB, ticket, toApp } from "./helpers";

/// 用量計數與回報、額度用完(purrdr.server#77、ADR-0019):入站訊息計數、每分鐘回報後台(#76)、額度用完的關閉碼與 UTC 0:00 恢復、日誌只留聚合數字。
/// 從 HTTP 入口開 WebSocket;後台是假的;alarm 用 runDurableObjectAlarm 觸發。

const backend = new FakeBackend();

beforeEach(() => {
  backend.install();
});

afterEach(() => {
  backend.uninstall();
  vi.restoreAllMocks();
});

async function alarm(): Promise<boolean> {
  return runDurableObjectAlarm(roomStub());
}

async function pair() {
  const host = await openHost();
  const app = await openApp({ dev: DEV_1 });
  const up = await host.control({ type: "app", state: "up" });
  return { host, app, id: up.id as string };
}

describe("計數與回報", () => {
  it("入站訊息(app → 主機、主機 → app)都算;回報帶房間、匿名 id、訊息數、連線中的裝置代號與密鑰", async () => {
    const { host, app, id } = await pair();
    app.send(bytes(1));
    app.send(bytes(2));
    app.send(bytes(3));
    host.send(toApp(id, bytes(4)));
    host.send(toApp(id, bytes(5)));
    // 兩則主機訊息都送達 app,代表中繼都處理(也計數)過了,再觸發回報。
    await app.until(() => app.frames.filter((f) => typeof f !== "string").length === 2 || null, "both payloads");
    await host.until(() => host.frames.filter((f) => typeof f !== "string").length === 3 || null, "all app payloads");

    expect(await alarm()).toBe(true);

    expect(backend.calls).toHaveLength(1);
    const call = backend.calls[0]!;
    expect(call.authorization).toBe(`Bearer ${env.RELAY_REPORT_SECRET}`);
    expect(call.body).toMatchObject({ room: ROOM, sub: SUB, messages: 5, devices: [DEV_1] });
    expect(call.body.reportId.length).toBeGreaterThan(0);
  });

  it("協定 ping 不計數;主機不在線而被丟棄的訊息仍計數(入站就算)", async () => {
    const app = await openApp({ dev: DEV_1 });
    app.send("ping");
    app.send("ping");
    await app.until(() => app.frames.filter((f) => f === "pong").length === 2 || null, "pongs");
    app.send(bytes(1));
    await app.control({ type: "dropped", reason: "host_offline" });

    await alarm();

    expect(backend.calls[0]!.body.messages).toBe(1);
  });

  it("已經離開的連線在回報前送過的訊息也算", async () => {
    const { host, app } = await pair();
    app.send(bytes(1));
    app.send(bytes(2));
    await host.until(() => host.frames.filter((f) => typeof f !== "string").length === 2 || null, "two payloads");
    app.ws.close(1000, "bye");
    await host.control({ type: "app", state: "down" });

    await alarm();

    expect(backend.calls[0]!.body.messages).toBe(2);
    expect(backend.calls[0]!.body.devices).toEqual([]);
  });

  it("DO 休眠(被收回記憶體)後訊息數與連線都還在", async () => {
    const { host, app, id } = await pair();
    app.send(bytes(1));
    app.send(bytes(2));
    await host.until(() => host.frames.filter((f) => typeof f !== "string").length === 2 || null, "two payloads");

    await evictDurableObject(roomStub());
    app.send(bytes(3));
    await host.until(() => host.frames.filter((f) => typeof f !== "string").length === 3 || null, "payload after eviction");
    host.send(toApp(id, bytes(9)));
    await app.until(() => app.frames.find((f) => typeof f !== "string"), "reply after eviction");
    await alarm();

    expect(backend.calls[0]!.body).toMatchObject({ messages: 4, devices: [DEV_1] });
  });

  it("有 app 連線時每分鐘持續回報(讓後台的連線裝置數保持新鮮),送完 0 則也會再排下一次", async () => {
    const { host, app } = await pair();
    app.send(bytes(1));
    // 等訊息送達主機才觸發回報,否則第一次回報可能先於計數(競爭條件)。
    await host.frame(1);

    expect(await alarm()).toBe(true);
    expect(await alarm()).toBe(true);

    expect(backend.calls.map((call) => call.body.messages)).toEqual([1, 0]);
    expect(new Set(backend.calls.map((call) => call.body.reportId)).size).toBe(2);
  });

  it("連線變動排的回報(幾秒後)不會被已經排好的每分鐘 alarm 蓋掉:alarm 取最早的時間", async () => {
    const { app } = await pair();
    app.send(bytes(1));
    await alarm();
    // 這時下一次 alarm 排在約 60 秒後;app 連線有變動,要提早到幾秒後。
    const before = await runInDurableObject(roomStub(), (_instance, state) => state.storage.getAlarm());
    await openApp({ dev: DEV_2 });
    const after = await runInDurableObject(roomStub(), (_instance, state) => state.storage.getAlarm());

    expect(before! - Date.now()).toBeGreaterThan(30_000);
    expect(after! - Date.now()).toBeLessThan(10_000);
  });

  it("最後一個 app 離開後補一次空裝置回報就停,不再喚醒", async () => {
    const { host, app } = await pair();
    app.send(bytes(1));
    await host.until(() => host.frames.find((f) => typeof f !== "string"), "payload");
    await alarm();
    app.ws.close(1000, "bye");
    await host.control({ type: "app", state: "down" });

    expect(await alarm()).toBe(true);
    expect(backend.calls.at(-1)!.body).toMatchObject({ messages: 0, devices: [] });
    expect(await alarm()).toBe(false);
  });

  it("只有主機連線、沒有訊息:沒有東西要回報,不排 alarm、不呼叫後台", async () => {
    await openHost();

    expect(await alarm()).toBe(false);
    expect(backend.calls).toHaveLength(0);
  });

  it("回報失敗:下次用同一個回報 id 與同樣的訊息數重送,期間新增的訊息放進之後的回報,不遺失", async () => {
    const { host, app } = await pair();
    app.send(bytes(1));
    app.send(bytes(2));
    await host.until(() => host.frames.filter((f) => typeof f !== "string").length === 2 || null, "payloads");
    backend.status = 500;
    await alarm();
    app.send(bytes(3));
    await host.until(() => host.frames.filter((f) => typeof f !== "string").length === 3 || null, "third payload");

    backend.status = 200;
    await alarm();
    await alarm();

    const [failed, retry, next] = backend.calls.map((call) => call.body);
    expect(retry!.reportId).toBe(failed!.reportId);
    expect(retry!.messages).toBe(2);
    expect(next!.reportId).not.toBe(failed!.reportId);
    expect(next!.messages).toBe(1);
  });

  it("後台回 4xx(例如配對已撤銷)的回報丟棄,不無限重送", async () => {
    const { app } = await pair();
    app.send(bytes(1));
    backend.status = 404;
    await alarm();

    backend.status = 200;
    await alarm();

    expect(backend.calls).toHaveLength(2);
    expect(backend.calls[1]!.body.reportId).not.toBe(backend.calls[0]!.body.reportId);
    expect(backend.calls[1]!.body.messages).toBe(0);
  });
});

describe("額度用完", () => {
  // 以執行當天的 UTC 日為基準(不寫死日期,否則跨日後測試會失敗);在測試開始時才取,不在收集階段取。
  const DAY = 24 * 60 * 60 * 1000;
  let TODAY = 0;
  let NOON = 0;
  beforeEach(() => {
    TODAY = Math.floor(Date.now() / DAY) * DAY;
    NOON = TODAY + 13 * 60 * 60 * 1000;
  });

  it("後台回報剩餘額度為 0:所有連線以 4429 關閉;新連線被拒 429 relay_quota_exhausted 並帶到 UTC 0:00 的 Retry-After", async () => {
    vi.spyOn(Date, "now").mockReturnValue(NOON);
    const { host, app } = await pair();
    app.send(bytes(1));
    backend.remaining = 0;

    await alarm();

    expect((await app.waitClosed()).code).toBe(4429);
    expect((await host.waitClosed()).code).toBe(4429);
    const refused = await connect(await ticket({ role: "app", dev: DEV_2 }));
    expect(refused.client).toBeNull();
    expect(refused.response.status).toBe(429);
    expect(refused.response.headers.get("retry-after")).toBe(String(11 * 3600));
    expect(((await refused.response.json()) as { error: { code: string } }).error.code).toBe("relay_quota_exhausted");
  });

  it("額度用完後補一次空裝置回報就停,不會每次回報都重新排 alarm", async () => {
    const { app } = await pair();
    app.send(bytes(1));
    backend.remaining = 0;
    await alarm();

    expect(await alarm()).toBe(true);
    expect(backend.calls.at(-1)!.body).toMatchObject({ messages: 0, devices: [] });
    expect(await alarm()).toBe(false);
  });

  it("UTC 0:00 之後恢復:同一個房間可以再連", async () => {
    vi.spyOn(Date, "now").mockReturnValue(NOON);
    const { app } = await pair();
    app.send(bytes(1));
    backend.remaining = 0;
    await alarm();
    // 隔天後台會給新的額度;之後若還有排程中的回報,拿到的是新額度,不會再把房間鎖起來。
    backend.remaining = 100_000;
    vi.spyOn(Date, "now").mockReturnValue(TODAY + DAY);

    const again = await connect(await ticket({ role: "host" }));

    expect(again.response.status).toBe(101);
  });

  it("23:59:59 仍然被拒", async () => {
    vi.spyOn(Date, "now").mockReturnValue(NOON);
    const { app } = await pair();
    app.send(bytes(1));
    backend.remaining = 0;
    await alarm();
    vi.spyOn(Date, "now").mockReturnValue(TODAY + DAY - 1000);

    const refused = await connect(await ticket({ role: "host" }));

    expect(refused.response.status).toBe(429);
  });

  it("剩餘額度大於 0 時連線照常", async () => {
    const { host, app } = await pair();
    app.send(bytes(1));
    backend.remaining = 1;

    await alarm();
    app.send(bytes(2));

    await host.until(() => host.frames.filter((f) => typeof f !== "string").length === 2 || null, "second payload");
    expect(app.closed).toBeNull();
  });
});

describe("沒設好時不收連線", () => {
  it("沒設後台網址或回報密鑰:升級回 503 relay_unavailable", async () => {
    const original = { url: env.BACKEND_URL, secret: env.RELAY_REPORT_SECRET };
    try {
      (env as { BACKEND_URL?: string }).BACKEND_URL = undefined;
      const noUrl = await connect(await ticket());
      expect(noUrl.response.status).toBe(503);
      expect(((await noUrl.response.json()) as { error: { code: string } }).error.code).toBe("relay_unavailable");

      (env as { BACKEND_URL?: string }).BACKEND_URL = original.url;
      (env as { RELAY_REPORT_SECRET?: string }).RELAY_REPORT_SECRET = undefined;
      const noSecret = await connect(await ticket());
      expect(noSecret.response.status).toBe(503);
    } finally {
      (env as { BACKEND_URL?: string }).BACKEND_URL = original.url;
      (env as { RELAY_REPORT_SECRET?: string }).RELAY_REPORT_SECRET = original.secret;
    }
  });
});

describe("日誌", () => {
  it("只有聚合數字:不出現憑證、房間 id、匿名 id、裝置代號、連線 id、IP 或內容;而且確實有記錄", async () => {
    const lines: string[] = [];
    const record = (...args: unknown[]) => {
      lines.push(args.map((arg) => (typeof arg === "string" ? arg : JSON.stringify(arg))).join(" "));
    };
    vi.spyOn(console, "log").mockImplementation(record);
    vi.spyOn(console, "info").mockImplementation(record);
    vi.spyOn(console, "warn").mockImplementation(record);
    vi.spyOn(console, "error").mockImplementation(record);
    const token = await ticket({ role: "app", dev: DEV_1 });
    const { response, client } = await connect(token, { "cf-connecting-ip": "203.0.113.9" });
    expect(response.status).toBe(101);
    const host = await openHost();
    const up = await host.control({ type: "app", state: "up" });
    client!.send(bytes(0xde, 0xad, 0xbe, 0xef));
    await host.until(() => host.frames.find((f) => typeof f !== "string"), "payload");
    backend.status = 500;
    await alarm();
    client!.ws.close(1000, "bye");
    await host.control({ type: "app", state: "down" });
    await connect("garbage-ticket");

    const text = lines.join("\n");
    expect(lines.length).toBeGreaterThan(0);
    for (const secret of [token, ROOM, SUB, DEV_1, up.id as string, "203.0.113.9", "deadbeef", env.RELAY_REPORT_SECRET!]) {
      expect(text).not.toContain(secret);
    }
  });
});
