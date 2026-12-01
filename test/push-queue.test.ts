import { env } from "cloudflare:workers";
import { createExecutionContext, createMessageBatch, getQueueResult } from "cloudflare:test";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import worker from "../src/index";
import { api, identityProviders } from "./fakes";
import { blocked, hashOf, member, pairingKey, push, register } from "./push-kinds-support";

/// 推播投遞佇列(purrdr.server#52、ADR-0004):POST /v1/push 在開關開啟時改入佇列,消費端送 APNs。
/// 只看外部行為:HTTP 請求與佇列訊息進,假 APNs 的請求與 D1 狀態出。

const QUEUE_NAME = "purrdr-push";
const MAX_RETRIES = 5;

type QueuedMessage = Record<string, any>;
let enqueued: QueuedMessage[];

beforeEach(() => {
  enqueued = [];
  // 攔下生產端送出的訊息,測試自己餵給消費端(不讓本機佇列自動消費,免得時序不確定)。
  vi.spyOn(env.PUSH_QUEUE, "send").mockImplementation(async (body: unknown) => {
    enqueued.push(JSON.parse(JSON.stringify(body)));
    return {} as QueueSendResponse;
  });
});

afterEach(() => {
  vi.restoreAllMocks();
  env.PUSH_QUEUE_ENABLED = "false";
});

function enableQueue() {
  env.PUSH_QUEUE_ENABLED = "true";
}

async function pairedWith(kinds: string[]) {
  const me = await member();
  const key = pairingKey();
  await register(me.accessToken, key, { kinds });
  return { me, key, keyHash: await hashOf(key) };
}

/// 把一則訊息交給消費端(第 `attempts` 次投遞),回傳佇列看到的 ack／retry 結果。
async function consume(body: unknown, options: { attempts?: number; id?: string } = {}) {
  const id = options.id ?? "message-1";
  const batch = createMessageBatch(QUEUE_NAME, [{ id, timestamp: Date.now(), attempts: options.attempts ?? 1, body }]);
  const ctx = createExecutionContext();
  await worker.queue!(batch, env as Env, ctx);
  const result = await getQueueResult(batch, ctx);
  return {
    acked: result.explicitAcks.includes(id),
    retried: result.retryMessages.find((retry) => retry.msgId === id) ?? null,
  };
}

async function sentToday(accessToken: string): Promise<number> {
  const response = await api("GET", "/v1/members/me", { accessToken });
  return response.body.member.pushUsage.sent;
}

const count = async (table: string): Promise<number> => (await env.DB.prepare(`SELECT COUNT(*) AS n FROM ${table}`).first<{ n: number }>())!.n;

describe("開關", () => {
  it("預設關:POST /v1/push 照舊直接送 APNs,不入佇列", async () => {
    const { key } = await pairedWith(["blocked"]);

    const sent = await push(blocked(key));

    expect(sent.body).toEqual({ delivered: true });
    expect(identityProviders.apnsCalls).toHaveLength(1);
    expect(enqueued).toHaveLength(0);
  });

  it("開啟:POST /v1/push 只入佇列、不直接送 APNs,回 delivered true", async () => {
    enableQueue();
    const { key } = await pairedWith(["blocked"]);

    const sent = await push(blocked(key));

    expect(sent.status).toBe(200);
    expect(sent.body).toEqual({ delivered: true });
    expect(identityProviders.apnsCalls).toHaveLength(0);
    expect(enqueued).toHaveLength(1);
  });

  it("開啟:種類不在偏好內不入佇列,回 delivered false", async () => {
    enableQueue();
    const { key } = await pairedWith(["done"]);

    const sent = await push(blocked(key));

    expect(sent.body).toEqual({ delivered: false });
    expect(enqueued).toHaveLength(0);
  });

  it("開啟:速率限制照舊在請求端回 429、超過的不入佇列", async () => {
    enableQueue();
    const { key } = await pairedWith(["blocked"]);

    for (let sent = 0; sent < 10; sent += 1) {
      expect((await push(blocked(key))).status).toBe(200);
    }
    const limited = await push(blocked(key));

    expect(limited.status).toBe(429);
    expect(enqueued).toHaveLength(10);
  });
});

describe("排隊內容", () => {
  it("不含配對密鑰原文與對話內容,只有配對雜湊與通知欄位", async () => {
    enableQueue();
    const { key, keyHash } = await pairedWith(["blocked"]);

    await push({ ...blocked(key), tab: "Claude" });

    const text = JSON.stringify(enqueued[0]);
    expect(text).not.toContain(key);
    expect(text).toContain(keyHash);
    expect(Object.keys(enqueued[0]!).sort()).toEqual(["expiresAt", "id", "keyHash", "push"]);
    expect(enqueued[0]!.push).toEqual({ kind: "status", workspace: "weather-app", status: "blocked", pane: "w2:p1", tab: "Claude", workSeconds: null });
  });
});

describe("消費端送出", () => {
  it("送到假 APNs 一次、payload 與直接送相同、扣一則每日則數、ack", async () => {
    enableQueue();
    const { me, key, keyHash } = await pairedWith(["blocked"]);
    await push(blocked(key));

    const outcome = await consume(enqueued[0]);

    expect(outcome).toEqual({ acked: true, retried: null });
    expect(identityProviders.apnsCalls).toHaveLength(1);
    expect(identityProviders.apnsCalls[0]!.payload.aps.alert).toEqual({ title: "weather-app", "loc-key": "An agent needs you." });
    expect(identityProviders.apnsCalls[0]!.payload.pairing).toBe(keyHash);
    expect(await sentToday(me.accessToken)).toBe(1);
  });

  it("同一則重複投遞只送一次、只扣一則", async () => {
    enableQueue();
    const { me, key } = await pairedWith(["blocked"]);
    await push(blocked(key));

    await consume(enqueued[0], { attempts: 1 });
    const second = await consume(enqueued[0], { attempts: 2 });

    expect(second.acked).toBe(true);
    expect(identityProviders.apnsCalls).toHaveLength(1);
    expect(await sentToday(me.accessToken)).toBe(1);
  });

  it("主機服務事件:同一事件另一則訊息在 24 小時內只送一次", async () => {
    enableQueue();
    const { key } = await pairedWith(["host_service"]);
    await push({ key, event: "host_service_update_available" });
    await push({ key, event: "host_service_update_available" });

    await consume(enqueued[0], { id: "first" });
    const duplicate = await consume(enqueued[1], { id: "second" });

    expect(duplicate.acked).toBe(true);
    expect(identityProviders.apnsCalls).toHaveLength(1);
  });
});

describe("暫時失敗與重試", () => {
  it("APNs 回 503:30 秒後重試,不扣則數、不留去重登記;重試成功後只送出一次", async () => {
    enableQueue();
    const { me, key } = await pairedWith(["host_service"]);
    await push({ key, event: "host_service_update_available" });
    identityProviders.apnsReplies = [{ status: 503, reason: "ServiceUnavailable" }];

    const first = await consume(enqueued[0], { attempts: 1 });

    expect(first.acked).toBe(false);
    expect(first.retried).toMatchObject({ msgId: "message-1" });
    expect(await sentToday(me.accessToken)).toBe(0);
    expect(await count("host_service_push_events")).toBe(0);

    const second = await consume(enqueued[0], { attempts: 2 });

    expect(second.acked).toBe(true);
    expect(identityProviders.apnsCalls).toHaveLength(2);
    expect(await sentToday(me.accessToken)).toBe(1);
    expect(await count("host_service_push_events")).toBe(1);
  });

  it("連不上 APNs:同樣重試、不扣則數", async () => {
    enableQueue();
    const { me, key } = await pairedWith(["blocked"]);
    await push(blocked(key));
    identityProviders.apnsHold = async () => {
      throw new Error("network down");
    };

    const outcome = await consume(enqueued[0]);

    expect(outcome.retried).toMatchObject({ msgId: "message-1" });
    expect(await sentToday(me.accessToken)).toBe(0);
  });

  it("失敗後的原因留在 push_delivery_failures,成功送出後清掉", async () => {
    enableQueue();
    const { key } = await pairedWith(["blocked"]);
    await push(blocked(key));
    identityProviders.apnsReplies = [{ status: 503, reason: "ServiceUnavailable" }];

    await consume(enqueued[0], { attempts: 1 });
    const failure = await env.DB.prepare("SELECT message_id, kind, attempts, reason, dead FROM push_delivery_failures").first();

    expect(failure).toMatchObject({ message_id: enqueued[0]!.id, kind: "blocked", attempts: 1, dead: 0 });
    expect(String(failure!.reason)).toContain("503");
    expect(String(failure!.reason)).toContain("ServiceUnavailable");

    await consume(enqueued[0], { attempts: 2 });

    expect(await count("push_delivery_failures")).toBe(0);
  });
});

/// 第一次執行符合 `statement` 的 SQL 時丟例外,之後照常。
function failDatabaseOnce(statement: RegExp) {
  const original = env.DB.prepare.bind(env.DB);
  let failed = false;
  vi.spyOn(env.DB, "prepare").mockImplementation((sql: string) => {
    if (!failed && statement.test(sql)) {
      failed = true;
      throw new Error("database unavailable");
    }
    return original(sql);
  });
}

describe("重試只送一次(記錄與送出各步失敗)", () => {
  it("送出前登記失敗:沒送出、交回佇列;重試後只送一次、扣一則", async () => {
    enableQueue();
    const { me, key } = await pairedWith(["blocked"]);
    await push(blocked(key));
    failDatabaseOnce(/INTO push_delivered_messages/);

    const first = await consume(enqueued[0], { attempts: 1 });
    const second = await consume(enqueued[0], { attempts: 2 });

    expect(first.retried).not.toBeNull();
    expect(second.acked).toBe(true);
    expect(identityProviders.apnsCalls).toHaveLength(1);
    expect(await sentToday(me.accessToken)).toBe(1);
  });

  it("送出後的收尾失敗:交回佇列,重試只 ack、不再送", async () => {
    enableQueue();
    const { me, key } = await pairedWith(["blocked"]);
    await push(blocked(key));
    failDatabaseOnce(/DELETE FROM push_delivery_failures/);

    const first = await consume(enqueued[0], { attempts: 1 });
    const second = await consume(enqueued[0], { attempts: 2 });

    expect(first.retried).not.toBeNull();
    expect(second.acked).toBe(true);
    expect(identityProviders.apnsCalls).toHaveLength(1);
    expect(await sentToday(me.accessToken)).toBe(1);
  });

  it("去重登記失敗:沒送出;重試後只送一次", async () => {
    enableQueue();
    const { key } = await pairedWith(["host_service"]);
    await push({ key, event: "host_service_update_available" });
    failDatabaseOnce(/INTO host_service_push_events/);

    const first = await consume(enqueued[0], { attempts: 1 });
    const second = await consume(enqueued[0], { attempts: 2 });

    expect(first.retried).not.toBeNull();
    expect(second.acked).toBe(true);
    expect(identityProviders.apnsCalls).toHaveLength(1);
  });

  it("APNs 失敗:登記還回,重試能送出;成功後同一則再來不重送", async () => {
    enableQueue();
    const { key } = await pairedWith(["blocked"]);
    await push(blocked(key));
    identityProviders.apnsReplies = [{ status: 503, reason: "ServiceUnavailable" }];

    await consume(enqueued[0], { attempts: 1 });
    await consume(enqueued[0], { attempts: 2 });
    await consume(enqueued[0], { attempts: 3 });

    expect(identityProviders.apnsCalls).toHaveLength(2);
  });
});

describe("死信", () => {
  it("重試用盡(第 6 次投遞仍失敗):標成死信並記下原因,交回佇列進死信佇列", async () => {
    enableQueue();
    const { me, key } = await pairedWith(["blocked"]);
    await push(blocked(key));
    identityProviders.apnsReplies = [{ status: 503, reason: "ServiceUnavailable" }];

    const outcome = await consume(enqueued[0], { attempts: MAX_RETRIES + 1 });

    expect(outcome.retried).not.toBeNull();
    const failure = await env.DB.prepare("SELECT attempts, reason, dead FROM push_delivery_failures").first();
    expect(failure).toMatchObject({ attempts: MAX_RETRIES + 1, dead: 1 });
    expect(String(failure!.reason)).toContain("ServiceUnavailable");
    expect(await sentToday(me.accessToken)).toBe(0);
  });

  it("第 5 次投遞失敗:還沒進死信(dead 0)", async () => {
    enableQueue();
    const { key } = await pairedWith(["blocked"]);
    await push(blocked(key));
    identityProviders.apnsReplies = [{ status: 500, reason: "InternalServerError" }];

    await consume(enqueued[0], { attempts: MAX_RETRIES });

    expect(await env.DB.prepare("SELECT dead FROM push_delivery_failures").first()).toMatchObject({ dead: 0 });
  });

  it("APNs 永久拒絕(400):不重試,直接記為死信並 ack", async () => {
    enableQueue();
    const { me, key } = await pairedWith(["blocked"]);
    await push(blocked(key));
    identityProviders.apnsReplies = [{ status: 400, reason: "BadTopic" }];

    const outcome = await consume(enqueued[0]);

    expect(outcome).toEqual({ acked: true, retried: null });
    expect(await env.DB.prepare("SELECT dead, reason FROM push_delivery_failures").first()).toMatchObject({ dead: 1, reason: expect.stringContaining("BadTopic") });
    expect(await sentToday(me.accessToken)).toBe(0);
  });
});

describe("過期不送", () => {
  it("到期時間已過:不送 APNs、不扣則數、ack", async () => {
    enableQueue();
    const { me, key } = await pairedWith(["blocked"]);
    await push(blocked(key));
    const stale = { ...enqueued[0], expiresAt: Date.now() - 1 };

    const outcome = await consume(stale);

    expect(outcome).toEqual({ acked: true, retried: null });
    expect(identityProviders.apnsCalls).toHaveLength(0);
    expect(await sentToday(me.accessToken)).toBe(0);
  });

  it("到期時間在未來:照常送", async () => {
    enableQueue();
    const { key } = await pairedWith(["blocked"]);
    await push(blocked(key));
    expect(enqueued[0]!.expiresAt).toBeGreaterThan(Date.now());

    await consume(enqueued[0]);

    expect(identityProviders.apnsCalls).toHaveLength(1);
  });
});

describe("排隊中的狀態改變", () => {
  it("撤銷配對後:不送、ack", async () => {
    enableQueue();
    const { me, key, keyHash } = await pairedWith(["blocked"]);
    await push(blocked(key));
    await api("DELETE", `/v1/members/me/push-pairings/${keyHash}`, { accessToken: me.accessToken });

    const outcome = await consume(enqueued[0]);

    expect(outcome).toEqual({ acked: true, retried: null });
    expect(identityProviders.apnsCalls).toHaveLength(0);
  });

  it("刪除帳號後:不送、ack", async () => {
    enableQueue();
    const { me, key } = await pairedWith(["blocked"]);
    await push(blocked(key));
    await env.DB.prepare("DELETE FROM members WHERE id = ?").bind(me.id).run();

    const outcome = await consume(enqueued[0]);

    expect(outcome).toEqual({ acked: true, retried: null });
    expect(identityProviders.apnsCalls).toHaveLength(0);
  });

  it("排隊後使用者關掉這個種類:不送", async () => {
    enableQueue();
    const { me, key, keyHash } = await pairedWith(["blocked"]);
    await push(blocked(key));
    await api("PATCH", `/v1/members/me/push-pairings/${keyHash}`, { accessToken: me.accessToken, body: { kinds: ["done"] } });

    const outcome = await consume(enqueued[0]);

    expect(outcome.acked).toBe(true);
    expect(identityProviders.apnsCalls).toHaveLength(0);
  });

  it("APNs 回 410(權杖失效):配對刪除、不重試、不扣則數", async () => {
    enableQueue();
    const { me, key } = await pairedWith(["blocked"]);
    await push(blocked(key));
    identityProviders.apnsReplies = [{ status: 410, reason: "Unregistered" }];

    const outcome = await consume(enqueued[0]);

    expect(outcome).toEqual({ acked: true, retried: null });
    expect(await count("push_pairings")).toBe(0);
    expect(await count("push_delivery_failures")).toBe(0);
    expect(await sentToday(me.accessToken)).toBe(0);
  });

  it("今日已達上限:不送、不重試", async () => {
    enableQueue();
    const { me, key } = await pairedWith(["blocked"]);
    await env.DB.prepare("UPDATE members SET daily_push_limit = 0 WHERE id = ?").bind(me.id).run();
    await push(blocked(key));

    const outcome = await consume(enqueued[0]);

    expect(outcome).toEqual({ acked: true, retried: null });
    expect(identityProviders.apnsCalls).toHaveLength(0);
  });
});

describe("測試通知", () => {
  it("走同一條佇列、不看種類偏好", async () => {
    enableQueue();
    const { key } = await pairedWith(["done"]);
    await push({ key, event: "test", host_name: "Mac mini" });

    const outcome = await consume(enqueued[0]);

    expect(outcome.acked).toBe(true);
    expect(identityProviders.apnsCalls[0]!.payload.event).toBe("test");
  });
});
