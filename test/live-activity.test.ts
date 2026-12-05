import { env } from "cloudflare:workers";
import { createExecutionContext, createScheduledController, waitOnExecutionContext } from "cloudflare:test";
import { afterEach, describe, expect, it, vi } from "vitest";
import worker from "../src/index";
import { api, identityProviders } from "./fakes";
import { DEVICE_ID, hashOf, member, pairingKey, register } from "./push-kinds-support";

/// 合併的即時動態(purrdr.server#54、purrdr.ios#ADR-0004 更新):主機服務回報每個 Agent 的狀態,後台合成一張(最多 5 列)推給 app 註冊的 Live Activity 權杖。
/// 只看外部行為:HTTP 與 scheduled 入口進,假 APNs 的請求與 D1 狀態出。

const MINUTE = 60_000;
const HOUR = 60 * MINUTE;
const T0 = 1_800_000_000_000;
const ACTIVITY_TOKEN = "c3".repeat(32);

afterEach(() => {
  vi.restoreAllMocks();
});

function setNow(offsetMs: number) {
  vi.spyOn(Date, "now").mockReturnValue(T0 + offsetMs);
}

async function runScheduled() {
  const ctx = createExecutionContext();
  await worker.scheduled!(createScheduledController({ cron: "*/5 * * * *" }), env, ctx);
  await waitOnExecutionContext(ctx);
}

/// 一個會員、一組配對(裝置 DEVICE_ID),可選擇註冊 Live Activity 權杖。
async function setup(options: { withToken?: boolean; hostName?: string } = {}) {
  const me = await member();
  const key = pairingKey();
  expect((await register(me.accessToken, key, { deviceId: DEVICE_ID, kinds: ["blocked"], name: options.hostName ?? "Mac mini" })).status).toBe(201);
  if (options.withToken !== false) {
    expect((await registerToken(me.accessToken)).status).toBe(204);
  }
  return { me, key, keyHash: await hashOf(key) };
}

const registerToken = (accessToken: string, body: Record<string, unknown> = {}) =>
  api("PUT", "/v1/members/me/live-activity-token", { accessToken, body: { deviceId: DEVICE_ID, pushToken: ACTIVITY_TOKEN, environment: "production", ...body } });

const report = (key: string, agentId: string, state: string, extra: Record<string, unknown> = {}) =>
  api("POST", "/v1/live-activity", { body: { key, agentId, agent: "claude", state, ...extra } });

const activityCalls = () => identityProviders.apnsCalls.filter((call) => call.headers["apns-push-type"] === "liveactivity");
const lastContent = () => (activityCalls().at(-1)!.payload.aps as any)["content-state"] as { rows: Array<Record<string, any>>; hidden: number; needsYou: number };
const lastRowIds = () => lastContent().rows.map((row) => row.id);

describe("Live Activity 權杖", () => {
  it("註冊後可再更新、可移除;不是自己的裝置回 404", async () => {
    const { me } = await setup({ withToken: false });

    expect((await registerToken(me.accessToken)).status).toBe(204);
    expect((await registerToken(me.accessToken, { pushToken: "d4".repeat(32) })).status).toBe(204);
    const stored = await env.DB.prepare("SELECT token FROM live_activity_tokens WHERE device_id = ?").bind(DEVICE_ID).all<{ token: string }>();
    expect(stored.results).toEqual([{ token: "d4".repeat(32) }]);

    expect((await registerToken(me.accessToken, { deviceId: "99999999-9999-4999-8999-999999999999" })).status).toBe(404);
    expect((await registerToken(me.accessToken, { pushToken: "not-hex" })).status).toBe(400);
    expect((await registerToken(me.accessToken, { environment: "staging" })).status).toBe(400);

    expect((await api("DELETE", `/v1/members/me/live-activity-token?deviceId=${DEVICE_ID}`, { accessToken: me.accessToken })).status).toBe(204);
    expect((await env.DB.prepare("SELECT COUNT(*) AS n FROM live_activity_tokens").first<{ n: number }>())?.n).toBe(0);
  });

  it("沒有登入回 401", async () => {
    expect((await api("PUT", "/v1/members/me/live-activity-token", { body: { deviceId: DEVICE_ID, pushToken: ACTIVITY_TOKEN, environment: "production" } })).status).toBe(401);
  });
});

describe("POST /v1/live-activity", () => {
  it("以 liveactivity 推播類型與專用 topic 送到註冊的權杖", async () => {
    const { key } = await setup();
    setNow(0);

    const reply = await report(key, "agent-1", "running");

    expect(reply.status).toBe(200);
    expect(reply.body).toEqual({ delivered: true });
    const call = activityCalls()[0]!;
    expect(call.deviceToken).toBe(ACTIVITY_TOKEN);
    expect(call.providerTokenValid).toBe(true);
    expect(call.headers["apns-topic"]).toBe(`${env.APPLE_CLIENT_ID}.push-type.liveactivity`);
    expect(call.headers["apns-push-type"]).toBe("liveactivity");
    const aps = call.payload.aps as Record<string, any>;
    expect(aps.event).toBe("update");
    expect(aps.timestamp).toBe(Math.floor(T0 / 1000));
  });

  it("沒有註冊權杖時只記錄狀態、不送 APNs", async () => {
    const { key } = await setup({ withToken: false });

    const reply = await report(key, "agent-1", "running");

    expect(reply.body).toEqual({ delivered: false });
    expect(identityProviders.apnsCalls).toHaveLength(0);
    expect((await env.DB.prepare("SELECT COUNT(*) AS n FROM live_activity_agents").first<{ n: number }>())?.n).toBe(1);
  });

  it("一列帶 Agent 種類、狀態、主機名稱與配對識別;「需要你」帶核准卡識別", async () => {
    const { key, keyHash } = await setup({ hostName: "Studio" });
    setNow(0);
    await report(key, "agent-1", "waiting", { approvalId: "req-42" });

    expect(lastContent().rows).toEqual([
      { id: "agent-1", agent: "claude", state: "waiting", host: "Studio", pairing: keyHash, approvalId: "req-42", updatedAt: Math.floor(T0 / 1000) },
    ]);
    expect(lastContent().needsYou).toBe(1);
  });

  it("沒有核准卡識別時 approvalId 是 null", async () => {
    const { key } = await setup();
    await report(key, "agent-1", "running");

    expect(lastContent().rows[0]!.approvalId).toBeNull();
  });

  it("超過 5 列時只留 5 列:需要你優先,其次執行中、完成;同狀態依最近回報排;hidden 是被省略的列數", async () => {
    const { key } = await setup();
    const timeline: Array<[string, string]> = [
      ["done-old", "done"],
      ["run-old", "running"],
      ["wait-old", "waiting"],
      ["done-new", "done"],
      ["run-new", "running"],
      ["wait-new", "waiting"],
      ["run-newest", "running"],
    ];
    for (const [index, [agentId, state]] of timeline.entries()) {
      setNow(index * 1000);
      await report(key, agentId, state);
    }

    expect(lastRowIds()).toEqual(["wait-new", "wait-old", "run-newest", "run-new", "run-old"]);
    expect(lastContent().hidden).toBe(2);
    expect(lastContent().needsYou).toBe(2);
  });

  it("超過 5 列時被擠掉的「需要你」不存在:6 個需要你只留最近的 5 個,hidden 為 1,needsYou 仍是 6", async () => {
    const { key } = await setup();
    for (let index = 0; index < 6; index += 1) {
      setNow(index * 1000);
      await report(key, `wait-${index}`, "waiting");
    }

    expect(lastRowIds()).toEqual(["wait-5", "wait-4", "wait-3", "wait-2", "wait-1"]);
    expect(lastContent().hidden).toBe(1);
    expect(lastContent().needsYou).toBe(6);
  });

  it("同一個 Agent 再回報是更新那一列,不是新增", async () => {
    const { key } = await setup();
    setNow(0);
    await report(key, "agent-1", "running");
    setNow(MINUTE);
    await report(key, "agent-1", "waiting", { approvalId: "req-1" });

    expect(lastContent().rows.map((row) => [row.id, row.state])).toEqual([["agent-1", "waiting"]]);
  });

  it("合併同一個會員所有主機的 Agent", async () => {
    const first = await setup();
    const secondKey = pairingKey();
    await register(first.me.accessToken, secondKey, { deviceId: DEVICE_ID, kinds: ["blocked"], name: "Laptop" });
    setNow(0);
    await report(first.key, "agent-1", "running");
    setNow(1000);
    await report(secondKey, "agent-1", "running");

    expect(lastContent().rows.map((row) => row.host)).toEqual(["Laptop", "Mac mini"]);
  });

  it("不含對話內容與標題:不接受 title、workspace 等欄位,推播內容只有固定欄位", async () => {
    const { key } = await setup();

    for (const field of ["title", "workspace", "prompt", "message", "conversation"]) {
      expect((await report(key, "agent-1", "running", { [field]: "Fix login bug" })).status).toBe(400);
    }
    setNow(0);
    await report(key, "agent-1", "running");

    const row = lastContent().rows[0]!;
    expect(Object.keys(row).sort()).toEqual(["agent", "approvalId", "host", "id", "pairing", "state", "updatedAt"]);
    expect(Object.keys(activityCalls().at(-1)!.payload.aps as object).sort()).toEqual(["content-state", "event", "stale-date", "timestamp"]);
  });

  it("欄位驗證:壞的狀態、識別碼、未知欄位、配對不存在", async () => {
    const { key } = await setup();

    expect((await report(key, "agent-1", "sleeping")).status).toBe(400);
    expect((await report(key, "", "running")).status).toBe(400);
    expect((await report(key, "a b", "running")).status).toBe(400);
    expect((await report(key, "agent-1", "running", { approvalId: "x".repeat(65) })).status).toBe(400);
    expect((await report("0".repeat(64), "agent-1", "running")).status).toBe(404);
    expect((await report("zz", "agent-1", "running")).status).toBe(400);
  });

  it("不算每日推播則數,也不影響既有的 alert 推播", async () => {
    const { key } = await setup();
    await report(key, "agent-1", "running");

    expect((await env.DB.prepare("SELECT COUNT(*) AS n FROM push_daily_usage").first<{ n: number }>())?.n).toBe(0);
    const blocked = await api("POST", "/v1/push", { body: { key, workspace: "weather-app", status: "blocked", pane: "w2:p1" } });
    expect(blocked.body).toEqual({ delivered: true });
    expect(identityProviders.apnsCalls.at(-1)!.headers["apns-push-type"]).toBe("alert");
    expect(identityProviders.apnsCalls.at(-1)!.headers["apns-topic"]).toBe(env.APPLE_CLIENT_ID);
  });

  it("APNs 說權杖失效就移除那個權杖", async () => {
    const { key } = await setup();
    identityProviders.apnsReplies.push({ status: 410, reason: "Unregistered" });

    const reply = await report(key, "agent-1", "running");

    expect(reply.body).toEqual({ delivered: false });
    expect((await env.DB.prepare("SELECT COUNT(*) AS n FROM live_activity_tokens").first<{ n: number }>())?.n).toBe(0);
  });

  it("連不上 APNs 不讓回報失敗,狀態仍保留", async () => {
    const { key } = await setup();
    identityProviders.apnsHold = async () => {
      throw new Error("network down");
    };

    const reply = await report(key, "agent-1", "running");

    expect(reply.status).toBe(200);
    expect(reply.body).toEqual({ delivered: false });
    expect((await env.DB.prepare("SELECT COUNT(*) AS n FROM live_activity_agents").first<{ n: number }>())?.n).toBe(1);
  });
});

describe("過期", () => {
  async function presentAfter(state: string, elapsedMs: number): Promise<boolean> {
    const { key } = await setup();
    setNow(0);
    await report(key, "subject", state);
    setNow(elapsedMs - 1);
    await report(key, "other", "waiting");
    const stillThereJustBefore = lastRowIds().includes("subject");
    setNow(elapsedMs);
    await report(key, "other", "waiting");
    const stillThereAtLimit = lastRowIds().includes("subject");
    expect(stillThereJustBefore).toBe(true);
    return stillThereAtLimit;
  }

  it("執行中的列 2 小時過期", async () => {
    expect(await presentAfter("running", 2 * HOUR)).toBe(false);
  });

  it("等待中(需要你)的列 24 小時過期", async () => {
    expect(await presentAfter("waiting", 24 * HOUR)).toBe(false);
  });

  it("完成的列留 15 分", async () => {
    expect(await presentAfter("done", 15 * MINUTE)).toBe(false);
  });

  it("過期的列不佔 5 列名額", async () => {
    const { key } = await setup();
    setNow(0);
    for (let index = 0; index < 5; index += 1) {
      await report(key, `done-${index}`, "done");
    }
    setNow(16 * MINUTE);
    await report(key, "run-1", "running");

    expect(lastRowIds()).toEqual(["run-1"]);
    expect(lastContent().hidden).toBe(0);
  });

  it("stale-date 是顯示中的列最早過期的時間(Unix 秒)", async () => {
    const { key } = await setup();
    setNow(0);
    await report(key, "run-1", "running");
    await report(key, "done-1", "done");

    expect((activityCalls().at(-1)!.payload.aps as any)["stale-date"]).toBe(Math.floor((T0 + 15 * MINUTE) / 1000));
  });

  it("排程:列過期後推出更新;全部過期就結束這張即時動態並清掉資料", async () => {
    const { key } = await setup();
    setNow(0);
    await report(key, "run-1", "running");
    await report(key, "done-1", "done");

    setNow(16 * MINUTE);
    await runScheduled();
    expect(lastRowIds()).toEqual(["run-1"]);
    expect((activityCalls().at(-1)!.payload.aps as any).event).toBe("update");

    setNow(2 * HOUR);
    await runScheduled();
    const aps = activityCalls().at(-1)!.payload.aps as Record<string, any>;
    expect(aps.event).toBe("end");
    expect(aps["dismissal-date"]).toBe(Math.floor((T0 + 2 * HOUR) / 1000));
    expect((await env.DB.prepare("SELECT COUNT(*) AS n FROM live_activity_agents").first<{ n: number }>())?.n).toBe(0);

    const callsBefore = activityCalls().length;
    await runScheduled();
    expect(activityCalls()).toHaveLength(callsBefore);
  });
});

describe("清除", () => {
  it("配對撤銷或會員刪除後,Agent 列一併清掉", async () => {
    const { me, key, keyHash } = await setup();
    await report(key, "agent-1", "running");

    expect((await api("DELETE", `/v1/members/me/push-pairings/${keyHash}`, { accessToken: me.accessToken })).status).toBe(204);
    expect((await env.DB.prepare("SELECT COUNT(*) AS n FROM live_activity_agents").first<{ n: number }>())?.n).toBe(0);
  });

  it("會員刪除後權杖與 Agent 列都清掉", async () => {
    const { me, key } = await setup();
    await report(key, "agent-1", "running");

    expect((await api("DELETE", "/v1/members/me", { accessToken: me.accessToken })).status).toBe(204);
    expect((await env.DB.prepare("SELECT COUNT(*) AS n FROM live_activity_tokens").first<{ n: number }>())?.n).toBe(0);
    expect((await env.DB.prepare("SELECT COUNT(*) AS n FROM live_activity_agents").first<{ n: number }>())?.n).toBe(0);
  });
});
