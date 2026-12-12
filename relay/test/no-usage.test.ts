import { env } from "cloudflare:workers";
import { runInDurableObject } from "cloudflare:test";
import { afterEach, describe, expect, it, vi } from "vitest";
import { bytes, connect, DEV_1, openApp, openHost, ROOM, roomStub, SUB, ticket, toApp } from "./helpers";

/// 中繼服務不計用量、不排 alarm、不回報後台(purrdr.server#99、ADR-0021);只需要 BACKEND_URL 抓公鑰。

afterEach(() => {
  vi.restoreAllMocks();
});

function usageReportCalls(): number {
  return vi.mocked(globalThis.fetch).mock.calls.filter(([input]) => String(input instanceof Request ? input.url : input).includes("usage-report")).length;
}

describe("不計用量", () => {
  it("收發訊息與連線變動都不排 alarm、不呼叫後台的用量回報,訊息照常轉送", async () => {
    const host = await openHost();
    const app = await openApp({ dev: DEV_1 });
    const up = await host.control({ type: "app", state: "up" });
    app.send(bytes(1));
    host.send(toApp(up.id as string, bytes(2)));
    await app.until(() => app.frames.find((frame) => typeof frame !== "string"), "payload to app");
    await host.until(() => host.frames.find((frame) => typeof frame !== "string"), "payload to host");
    app.ws.close(1000, "bye");
    await host.control({ type: "app", state: "down" });

    expect(await runInDurableObject(roomStub(), (_instance, state) => state.storage.getAlarm())).toBeNull();
    expect(usageReportCalls()).toBe(0);
  });
});

describe("設定", () => {
  it("沒有回報密鑰也照常收連線", async () => {
    expect((env as { RELAY_REPORT_SECRET?: string }).RELAY_REPORT_SECRET).toBeUndefined();
    const { response } = await connect(await ticket());
    expect(response.status).toBe(101);
  });

  it("沒設後台網址(無法取公鑰):升級回 503 relay_unavailable", async () => {
    const original = env.BACKEND_URL;
    try {
      (env as { BACKEND_URL?: string }).BACKEND_URL = undefined;
      const { response } = await connect(await ticket());
      expect(response.status).toBe(503);
      expect(((await response.json()) as { error: { code: string } }).error.code).toBe("relay_unavailable");
    } finally {
      (env as { BACKEND_URL?: string }).BACKEND_URL = original;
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
    await host.until(() => host.frames.find((frame) => typeof frame !== "string"), "payload");
    client!.ws.close(1000, "bye");
    await host.control({ type: "app", state: "down" });
    await connect("garbage-ticket");

    const text = lines.join("\n");
    expect(lines.length).toBeGreaterThan(0);
    for (const secret of [token, ROOM, SUB, DEV_1, up.id as string, "203.0.113.9", "deadbeef"]) {
      expect(text).not.toContain(secret);
    }
  });
});
