import { env } from "cloudflare:workers";
import { createExecutionContext, createMessageBatch, getQueueResult } from "cloudflare:test";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import worker from "../src/index";
import { api, identityProviders } from "./fakes";
import { blocked, hashOf, member, pairingKey, push, register } from "./push-kinds-support";

/// 推播投遞佇列(purrdr.server#52、purrdr.ios#ADR-0004):POST /v1/push 在開關開啟時改入佇列,消費端送 APNs。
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
    expect(enqueued[0]!.push).toEqual({ kind: "status", workspace: "weather-app", status: "blocked", pane: "w2:p1", tab: "Claude", agent: null, workSeconds: null });
  });
});

describe("每則通知的到期時間(expiresAt,Unix 秒)", () => {
  const nowSeconds = () => Math.floor(Date.now() / 1000);

  it("沒帶:沿用預設 10 分鐘", async () => {
    enableQueue();
    const { key } = await pairedWith(["blocked"]);
    const before = Date.now();

    await push(blocked(key));

    expect(enqueued[0]!.expiresAt).toBeGreaterThanOrEqual(before + 10 * 60_000);
    expect(enqueued[0]!.expiresAt).toBeLessThanOrEqual(Date.now() + 10 * 60_000);
  });

  it("有帶:佇列訊息的到期是那個時間(毫秒),排隊內容不多出欄位", async () => {
    enableQueue();
    const { key } = await pairedWith(["blocked"]);
    const expiresAt = nowSeconds() + 90;

    const sent = await push({ ...blocked(key), expiresAt });

    expect(sent.body).toEqual({ delivered: true });
    expect(enqueued[0]!.expiresAt).toBe(expiresAt * 1000);
    expect(enqueued[0]!.push).not.toHaveProperty("expiresAt");
  });

  it("超過上限(1 小時)的收斂成上限", async () => {
    enableQueue();
    const { key } = await pairedWith(["blocked"]);

    await push({ ...blocked(key), expiresAt: nowSeconds() + 24 * 3600 });

    expect(enqueued[0]!.expiresAt).toBeLessThanOrEqual(Date.now() + 3600_000);
    expect(enqueued[0]!.expiresAt).toBeGreaterThan(Date.now() + 3500_000);
  });

  it("每種請求都能帶:主機服務事件、測試通知、用量通知", async () => {
    enableQueue();
    const { key } = await pairedWith(["host_service", "usage_alert"]);
    const expiresAt = nowSeconds() + 60;

    await push({ key, event: "host_service_update_available", expiresAt });
    await push({ key, event: "test", expiresAt });
    await push({ key, status: "usage", agent: "claude", threshold: 80, resetsAt: 1_900_000_000, expiresAt });

    expect(enqueued.map((message) => message.expiresAt)).toEqual([expiresAt * 1000, expiresAt * 1000, expiresAt * 1000]);
  });

  it("不合法(毫秒、負數、小數、字串)回 400", async () => {
    enableQueue();
    const { key } = await pairedWith(["blocked"]);

    for (const bad of [Date.now(), -1, 0, 1.5, "soon"]) {
      expect((await push({ ...blocked(key), expiresAt: bad })).status, String(bad)).toBe(400);
    }
    expect(enqueued).toHaveLength(0);
  });

  it("已經過期:不入佇列、不送,回 delivered false(開關開／關一致)", async () => {
    const { key } = await pairedWith(["blocked"]);
    const expired = { ...blocked(key), expiresAt: nowSeconds() - 5 };

    const direct = await push(expired);
    enableQueue();
    const queued = await push(expired);

    expect(direct.body).toEqual({ delivered: false });
    expect(queued.body).toEqual({ delivered: false });
    expect(enqueued).toHaveLength(0);
    expect(identityProviders.apnsCalls).toHaveLength(0);
  });

  it("開關關閉時帶未來的到期:照常直接送", async () => {
    const { key } = await pairedWith(["blocked"]);

    const sent = await push({ ...blocked(key), expiresAt: nowSeconds() + 60 });

    expect(sent.body).toEqual({ delivered: true });
    expect(identityProviders.apnsCalls).toHaveLength(1);
  });
});

describe("入佇列前就能判斷的結果:開關開／關回應一致", () => {
  for (const queueEnabled of [false, true]) {
    const mode = queueEnabled ? "開" : "關";
    const setMode = () => {
      if (queueEnabled) {
        enableQueue();
      }
    };

    it(`開關${mode}:配對不存在回 404`, async () => {
      setMode();

      const sent = await push(blocked(pairingKey()));

      expect(sent.status).toBe(404);
      expect(sent.body.error.code).toBe("pairing_not_found");
    });

    it(`開關${mode}:配對已撤銷回 410`, async () => {
      setMode();
      const { me } = await pairedWith(["blocked"]);
      const revokedKey = pairingKey();
      await env.DB.prepare("INSERT INTO revoked_push_pairings (key_hash, member_id, revoked_at) VALUES (?, ?, ?)").bind(await hashOf(revokedKey), me.id, Date.now()).run();

      const sent = await push(blocked(revokedKey));

      expect(sent.status).toBe(410);
      expect(sent.body.error.code).toBe("pairing_revoked");
    });

    it(`開關${mode}:今日已達上限回 429 daily_limit_reached、帶 retry-after、不入佇列`, async () => {
      setMode();
      const { me, key } = await pairedWith(["blocked"]);
      await env.DB.prepare("UPDATE members SET daily_push_limit = 0 WHERE id = ?").bind(me.id).run();

      const sent = await push(blocked(key));

      expect(sent.status).toBe(429);
      expect(sent.body.error.code).toBe("daily_limit_reached");
      expect(sent.headers.get("retry-after")).not.toBeNull();
      expect(enqueued).toHaveLength(0);
      expect(identityProviders.apnsCalls).toHaveLength(0);
    });

    it(`開關${mode}:已送過的主機服務事件 24 小時內回 delivered false`, async () => {
      setMode();
      const { key } = await pairedWith(["host_service"]);
      await push({ key, event: "host_service_update_available" });
      for (const message of enqueued) {
        await consume(message, { id: message.id });
      }

      const again = await push({ key, event: "host_service_update_available" });

      expect(again.body).toEqual({ delivered: false });
      expect(enqueued).toHaveLength(queueEnabled ? 1 : 0);
      expect(identityProviders.apnsCalls).toHaveLength(1);
    });

    it(`開關${mode}:已送過的用量通知回 delivered false`, async () => {
      setMode();
      const { key } = await pairedWith(["usage_alert"]);
      const usage = { key, status: "usage", agent: "claude", threshold: 80, resetsAt: 1_900_000_000 };
      await push(usage);
      for (const message of enqueued) {
        await consume(message, { id: message.id });
      }

      const again = await push(usage);

      expect(again.body).toEqual({ delivered: false });
      expect(identityProviders.apnsCalls).toHaveLength(1);
    });

    it(`開關${mode}:佇列暫停同一 pane 60 秒內只送一次`, async () => {
      setMode();
      const { key } = await pairedWith(["queue_paused"]);
      const paused = { key, workspace: "weather-app", status: "queue_paused", pane: "w2:p1" };
      await push(paused);
      for (const message of enqueued) {
        await consume(message, { id: message.id });
      }

      const again = await push(paused);

      expect(again.body).toEqual({ delivered: false });
      expect(identityProviders.apnsCalls).toHaveLength(1);
    });
  }

  it("只有入佇列後才知道的結果(APNs 失敗)才在請求端回 delivered true", async () => {
    enableQueue();
    const { key } = await pairedWith(["blocked"]);
    identityProviders.apnsReplies = [{ status: 400, reason: "BadTopic" }];

    const sent = await push(blocked(key));

    expect(sent.body).toEqual({ delivered: true });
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
