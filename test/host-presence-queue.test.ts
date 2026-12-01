import { env } from "cloudflare:workers";
import { createExecutionContext, createMessageBatch, createScheduledController, getQueueResult, waitOnExecutionContext } from "cloudflare:test";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import worker from "../src/index";
import { api, identityProviders } from "./fakes";
import { hashOf, member, pairingKey, register } from "./push-kinds-support";

/// 主機離線與已恢復通知在 `PUSH_QUEUE_ENABLED` 開啟時走推播佇列(purrdr.server#48):重試、死信、過期;關閉時行為不變(見 host-presence.test.ts)。

const MINUTE = 60_000;
const T0 = 1_800_000_000_000;

let enqueued: Record<string, any>[];

beforeEach(() => {
  enqueued = [];
  env.PUSH_QUEUE_ENABLED = "true";
  vi.spyOn(env.PUSH_QUEUE, "send").mockImplementation(async (body: unknown) => {
    enqueued.push(JSON.parse(JSON.stringify(body)));
    return {} as QueueSendResponse;
  });
});

afterEach(() => {
  vi.restoreAllMocks();
  env.PUSH_QUEUE_ENABLED = "false";
});

function setNow(offsetMinutes: number) {
  vi.spyOn(Date, "now").mockReturnValue(T0 + offsetMinutes * MINUTE);
}

const heartbeat = (key: string, state: string) => api("POST", "/v1/heartbeat", { body: { key, state } });

async function runScheduled() {
  const ctx = createExecutionContext();
  await worker.scheduled!(createScheduledController({ cron: "*/5 * * * *" }), env, ctx);
  await waitOnExecutionContext(ctx);
}

async function consume(body: unknown, attempts = 1) {
  const batch = createMessageBatch("purrdr-push", [{ id: "presence-1", timestamp: Date.now(), attempts, body }]);
  const ctx = createExecutionContext();
  await worker.queue!(batch, env as Env, ctx);
  const result = await getQueueResult(batch, ctx);
  return { acked: result.explicitAcks.includes("presence-1"), retried: result.retryMessages.length > 0 };
}

async function pairedOnline(kinds: string[]) {
  const me = await member();
  const key = pairingKey();
  await register(me.accessToken, key, { kinds });
  setNow(0);
  await heartbeat(key, "online");
  return { me, key };
}

/// 離線判定:20 分鐘沒心跳,排程送出離線通知。
async function goOffline() {
  setNow(20);
  await runScheduled();
}

describe("主機離線走佇列", () => {
  it("排程判離線時入佇列、不直接送 APNs;佇列內容只有雜湊與事件", async () => {
    const { key } = await pairedOnline(["host_offline"]);

    await goOffline();

    expect(identityProviders.apnsCalls).toHaveLength(0);
    expect(enqueued).toHaveLength(1);
    expect(JSON.stringify(enqueued[0])).not.toContain(key);
    expect(enqueued[0]!.keyHash).toBe(await hashOf(key));
  });

  it("消費端送出離線通知,payload 與直接送相同、算進每日則數", async () => {
    const { me, key } = await pairedOnline(["host_offline"]);
    await goOffline();

    const outcome = await consume(enqueued[0]);

    expect(outcome.acked).toBe(true);
    expect(identityProviders.apnsCalls).toHaveLength(1);
    expect(identityProviders.apnsCalls[0]!.payload.event).toBe("host_offline");
    expect(identityProviders.apnsCalls[0]!.payload.pairing).toBe(await hashOf(key));
    const snapshot = await api("GET", "/v1/members/me", { accessToken: me.accessToken });
    expect(snapshot.body.member.pushUsage.sent).toBe(1);
  });

  it("APNs 暫時失敗:交回佇列重試,不扣則數;重試後只送一次", async () => {
    const { me } = await pairedOnline(["host_offline"]);
    await goOffline();
    identityProviders.apnsReplies = [{ status: 503, reason: "ServiceUnavailable" }];

    const first = await consume(enqueued[0], 1);
    const second = await consume(enqueued[0], 2);

    expect(first.retried).toBe(true);
    expect(second.acked).toBe(true);
    expect(identityProviders.apnsCalls).toHaveLength(2);
    const snapshot = await api("GET", "/v1/members/me", { accessToken: me.accessToken });
    expect(snapshot.body.member.pushUsage.sent).toBe(1);
  });

  it("重複投遞同一則只送一次", async () => {
    await pairedOnline(["host_offline"]);
    await goOffline();

    await consume(enqueued[0], 1);
    await consume(enqueued[0], 2);

    expect(identityProviders.apnsCalls).toHaveLength(1);
  });

  it("排隊後使用者關掉這個種類:不送", async () => {
    const { me, key } = await pairedOnline(["host_offline"]);
    await goOffline();
    await api("PATCH", `/v1/members/me/push-pairings/${await hashOf(key)}`, { accessToken: me.accessToken, body: { kinds: ["blocked"] } });

    const outcome = await consume(enqueued[0]);

    expect(outcome.acked).toBe(true);
    expect(identityProviders.apnsCalls).toHaveLength(0);
  });

  it("入佇列失敗:排程不中斷", async () => {
    await pairedOnline(["host_offline"]);
    vi.spyOn(env.PUSH_QUEUE, "send").mockRejectedValue(new Error("queue down"));
    setNow(20);

    await expect(runScheduled()).resolves.toBeUndefined();
  });
});

describe("主機已恢復走佇列", () => {
  it("離線後第一個 online 心跳入佇列,消費端送 host_recovered", async () => {
    const { key } = await pairedOnline(["host_offline", "host_recovered"]);
    await goOffline();
    enqueued.length = 0;
    setNow(25);

    await heartbeat(key, "online");

    expect(identityProviders.apnsCalls).toHaveLength(0);
    expect(enqueued).toHaveLength(1);
    await consume(enqueued[0]);
    expect(identityProviders.apnsCalls[0]!.payload.event).toBe("host_recovered");
  });
});
