import { runInDurableObject } from "cloudflare:test";
import { afterEach, describe, expect, it, vi } from "vitest";
import { APP_KEY_1, bytes, connectApp, hashOf, HOST_KEY, openApp, ROOM, roomStub, startRoom, toApp } from "./helpers";

/// 中繼服務不計用量、不排 alarm、不連任何後台(purrdr.server#99、ADR-0032),日誌只留聚合數字。

afterEach(() => {
  vi.restoreAllMocks();
});

describe("不連後台、不計用量", () => {
  it("收發訊息與連線變動都不排 alarm、不發出任何對外請求,訊息照常轉送", async () => {
    const outbound = vi.spyOn(globalThis, "fetch");
    const host = await startRoom();
    const app = await openApp(APP_KEY_1);
    const up = await host.control({ type: "app", state: "up" });
    app.send(bytes(1));
    host.send(toApp(up.id as string, bytes(2)));
    await app.until(() => app.frames.find((frame) => typeof frame !== "string"), "payload to app");
    await host.until(() => host.frames.find((frame) => typeof frame !== "string"), "payload to host");
    app.ws.close(1000, "bye");
    await host.control({ type: "app", state: "down" });

    expect(await runInDurableObject(roomStub(), (_instance, state) => state.storage.getAlarm())).toBeNull();
    expect(outbound).not.toHaveBeenCalled();
  });
});

describe("日誌", () => {
  it("只有聚合數字:不出現任何金鑰、金鑰雜湊、房間 id、連線 id、IP 或內容;而且確實有記錄", async () => {
    const lines: string[] = [];
    const record = (...args: unknown[]) => {
      lines.push(args.map((arg) => (typeof arg === "string" ? arg : JSON.stringify(arg))).join(" "));
    };
    vi.spyOn(console, "log").mockImplementation(record);
    vi.spyOn(console, "info").mockImplementation(record);
    vi.spyOn(console, "warn").mockImplementation(record);
    vi.spyOn(console, "error").mockImplementation(record);
    const host = await startRoom();
    const { response, client } = await connectApp(APP_KEY_1, ROOM, { "cf-connecting-ip": "203.0.113.9" });
    expect(response.status).toBe(101);
    const up = await host.control({ type: "app", state: "up" });
    client!.send(bytes(0xde, 0xad, 0xbe, 0xef));
    await host.until(() => host.frames.find((frame) => typeof frame !== "string"), "payload");
    client!.ws.close(1000, "bye");
    await host.control({ type: "app", state: "down" });
    await connectApp("garbage-key");

    const text = lines.join("\n");
    expect(lines.length).toBeGreaterThan(0);
    for (const secret of [HOST_KEY, APP_KEY_1, await hashOf(APP_KEY_1), ROOM, up.id as string, "203.0.113.9", "deadbeef"]) {
      expect(text).not.toContain(secret);
    }
  });
});
