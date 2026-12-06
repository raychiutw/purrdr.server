import { env } from "cloudflare:workers";
import { createExecutionContext, createMessageBatch, getQueueResult } from "cloudflare:test";
import { afterEach, describe, expect, it, vi } from "vitest";
import worker from "../src/index";
import { api, identityProviders } from "./fakes";
import { blocked, hashOf, member, pairingKey, pairingsOf, push, register } from "./push-kinds-support";

/// 新裝置核准推播(purrdr.server#84、purrdr.ios#904):根層 `event: "device_approval"`,通用句,不帶驗證碼與新裝置名稱。

const approval = (key: string, extra: Record<string, unknown> = {}) => ({ key, event: "device_approval", ...extra });

describe("GET /v1/push-kinds 的 device_approval", () => {
  it("登錄為新種類:預設開、https 與 ssh、不限版本", async () => {
    const me = await member();

    const response = await api("GET", "/v1/push-kinds", { accessToken: me.accessToken });

    const kind = response.body.kinds.find((item: { code: string }) => item.code === "device_approval");
    expect(kind).toMatchObject({ code: "device_approval", defaultOn: true, transports: ["https", "ssh"], minServiceVersion: null, minPluginVersion: null, order: 65 });
    expect(kind.name["zh-Hant"]).toBe("新裝置核准");
  });

  it("kinds 可以帶 device_approval(清單裡有的種類都收);不帶 kinds 的舊配對預設不列入", async () => {
    const me = await member();
    const key = pairingKey();
    expect((await register(me.accessToken, key, { kinds: ["device_approval"] })).status).toBe(201);
    const legacy = pairingKey();
    await register(me.accessToken, legacy);

    const pairings = (await pairingsOf(me.accessToken)).body.pairings as { keyHash: string; kinds: string[] }[];

    const byHash = Object.fromEntries(pairings.map((item) => [item.keyHash, item.kinds]));
    expect(byHash[await hashOf(key)]).toEqual(["device_approval"]);
    expect(byHash[await hashOf(legacy)]).not.toContain("device_approval");
  });
});

describe("POST /v1/push 的 event: device_approval", () => {
  it("送出 APNs:根層保留 event 與 pairing,time-sensitive,通用句,不帶 pane、status、驗證碼", async () => {
    const me = await member();
    const key = pairingKey();
    await register(me.accessToken, key, { kinds: ["device_approval"], name: "Mac mini" });

    const response = await push(approval(key));

    expect(response.status).toBe(200);
    expect(response.body).toEqual({ delivered: true });
    const payload = identityProviders.apnsCalls[0]!.payload;
    expect(payload.event).toBe("device_approval");
    expect(payload.pairing).toBe(await hashOf(key));
    expect(payload).not.toHaveProperty("pane");
    expect(payload).not.toHaveProperty("status");
    expect(payload.aps["interruption-level"]).toBe("time-sensitive");
    expect(payload.aps["mutable-content"]).toBe(1);
    expect(payload.aps.alert["loc-key"]).toBe("A new device wants to join your host.");
    expect(payload.aps.alert.subtitle).toBe("Mac mini");
    expect(JSON.stringify(payload)).not.toMatch(/"(code|deviceName|device_name)"/);
  });

  it("帳號層級的安全提醒:配對的 kinds 沒開(或舊版 app 不帶 kinds)也照送", async () => {
    const me = await member();
    const off = pairingKey();
    const legacy = pairingKey();
    await register(me.accessToken, off, { kinds: ["blocked"] });
    await register(me.accessToken, legacy);

    expect((await push(approval(off))).body).toEqual({ delivered: true });
    expect((await push(approval(legacy))).body).toEqual({ delivered: true });
    expect(identityProviders.apnsCalls).toHaveLength(2);
  });

  it("只收白名單欄位:多帶驗證碼或裝置名稱 400", async () => {
    const me = await member();
    const key = pairingKey();
    await register(me.accessToken, key, { kinds: ["device_approval"] });

    expect((await push(approval(key, { code: "123456" }))).status).toBe(400);
    expect((await push(approval(key, { deviceName: "iPhone" }))).status).toBe(400);
    expect((await push(approval(key, { pane: "w2:p1" }))).status).toBe(400);
    expect((await push({ key, status: "device_approval" })).status).toBe(400);
    expect(identityProviders.apnsCalls).toHaveLength(0);
  });

  it("可以帶 expiresAt;已過期不送", async () => {
    const me = await member();
    const key = pairingKey();
    await register(me.accessToken, key, { kinds: ["device_approval"] });

    const expired = await push(approval(key, { expiresAt: Math.floor(Date.now() / 1000) - 10 }));

    expect(expired.body).toEqual({ delivered: false });
  });

  it("不認得的 event 行為不變(400),既有推播不受影響", async () => {
    const me = await member();
    const key = pairingKey();
    await register(me.accessToken, key, { kinds: ["device_approval", "blocked"] });

    expect((await push({ key, event: "nope" })).status).toBe(400);
    expect((await push(blocked(key))).body).toEqual({ delivered: true });
  });

  it("佇列開啟時入佇列,消費端送出同一份 payload", async () => {
    const enqueued: Record<string, any>[] = [];
    vi.spyOn(env.PUSH_QUEUE, "send").mockImplementation(async (body: unknown) => {
      enqueued.push(JSON.parse(JSON.stringify(body)));
      return {} as QueueSendResponse;
    });
    env.PUSH_QUEUE_ENABLED = "true";
    const me = await member();
    const key = pairingKey();
    await register(me.accessToken, key, { kinds: ["blocked"] });

    expect((await push(approval(key))).body).toEqual({ delivered: true });

    expect(enqueued).toHaveLength(1);
    const batch = createMessageBatch("purrdr-push", [{ id: "m1", timestamp: Date.now(), attempts: 1, body: enqueued[0] }]);
    const ctx = createExecutionContext();
    await worker.queue!(batch, env as Env, ctx);
    expect((await getQueueResult(batch, ctx)).explicitAcks).toContain("m1");
    expect(identityProviders.apnsCalls[0]!.payload.event).toBe("device_approval");
  });
});

afterEach(() => {
  vi.restoreAllMocks();
  env.PUSH_QUEUE_ENABLED = "false";
});
