import { env } from "cloudflare:workers";
import { createExecutionContext, createScheduledController, waitOnExecutionContext } from "cloudflare:test";
import { afterEach, describe, expect, it, vi } from "vitest";
import worker from "../src/index";
import { api, identityProviders } from "./fakes";
import { DEVICE_ID, OTHER_DEVICE_ID, hashOf, member, pairingKey, register } from "./push-kinds-support";

/// 每支裝置自己的即時動態清單(purrdr.server#92、purrdr.ios#1215):app 送出要顯示的項目(配對雜湊 + Agent id,最多 3 筆),
/// 後台對有清單的裝置只合成清單內的項目;沒送過清單的裝置維持自動挑選。

const MINUTE = 60_000;
const HOUR = 60 * MINUTE;
const T0 = 1_800_000_000_000;
const TOKEN_A = "c3".repeat(32);
const TOKEN_B = "d4".repeat(32);

afterEach(() => {
  vi.restoreAllMocks();
});

const setNow = (offsetMs: number) => vi.spyOn(Date, "now").mockReturnValue(T0 + offsetMs);

async function runScheduled() {
  const ctx = createExecutionContext();
  await worker.scheduled!(createScheduledController({ cron: "*/5 * * * *" }), env, ctx);
  await waitOnExecutionContext(ctx);
}

const putToken = (accessToken: string, deviceId: string, pushToken: string) =>
  api("PUT", "/v1/members/me/live-activity-token", { accessToken, body: { deviceId, pushToken, environment: "production" } });
const putList = (accessToken: string, body: Record<string, unknown>) => api("PUT", "/v1/members/me/live-activity-list", { accessToken, body });
const report = (key: string, agentId: string, state: string) => api("POST", "/v1/live-activity", { body: { key, agentId, agent: "claude", state } });

/// 一個會員、兩台主機(各一組配對,都掛在 DEVICE_ID 上)、兩支裝置(A = DEVICE_ID、B = OTHER_DEVICE_ID)各有 Live Activity 權杖。
async function setup() {
  const me = await member();
  const keyOne = pairingKey();
  const keyTwo = pairingKey();
  expect((await register(me.accessToken, keyOne, { deviceId: DEVICE_ID, kinds: ["blocked"], name: "Mac mini" })).status).toBe(201);
  expect((await register(me.accessToken, keyTwo, { deviceId: DEVICE_ID, kinds: ["blocked"], name: "Studio" })).status).toBe(201);
  expect((await register(me.accessToken, pairingKey(), { deviceId: OTHER_DEVICE_ID, kinds: ["blocked"], name: "iPad host" })).status).toBe(201);
  expect((await putToken(me.accessToken, DEVICE_ID, TOKEN_A)).status).toBe(204);
  expect((await putToken(me.accessToken, OTHER_DEVICE_ID, TOKEN_B)).status).toBe(204);
  return { me, keyOne, keyTwo, hashOne: await hashOf(keyOne), hashTwo: await hashOf(keyTwo) };
}

const callsTo = (token: string) => identityProviders.apnsCalls.filter((call) => call.headers["apns-push-type"] === "liveactivity" && call.deviceToken === token);
const lastTo = (token: string) => callsTo(token).at(-1)!.payload.aps as Record<string, any>;
const rowIdsTo = (token: string) => (lastTo(token)["content-state"].rows as Array<{ id: string }>).map((row) => row.id);
const count = async (table: string) => (await env.DB.prepare(`SELECT COUNT(*) AS n FROM ${table}`).first<{ n: number }>())?.n;

describe("PUT /v1/members/me/live-activity-list 驗證", () => {
  it("合法清單回 204,存下順序;再送是整份取代;重複項目去重(保留第一次)", async () => {
    const { me, hashOne, hashTwo } = await setup();

    const reply = await putList(me.accessToken, {
      deviceId: DEVICE_ID,
      items: [{ pairing: hashOne, agentId: "a" }, { pairing: hashTwo, agentId: "b" }, { pairing: hashOne, agentId: "a" }],
    });
    expect(reply.status).toBe(204);
    const stored = () => env.DB.prepare("SELECT key_hash, agent_id FROM live_activity_list_items WHERE device_id = ? ORDER BY position").bind(DEVICE_ID).all();
    expect((await stored()).results).toEqual([{ key_hash: hashOne, agent_id: "a" }, { key_hash: hashTwo, agent_id: "b" }]);

    expect((await putList(me.accessToken, { deviceId: DEVICE_ID, items: [{ pairing: hashTwo, agentId: "z" }] })).status).toBe(204);
    expect((await stored()).results).toEqual([{ key_hash: hashTwo, agent_id: "z" }]);
  });

  it("超過 3 筆回 400 live_activity_list_too_long,什麼都不存", async () => {
    const { me, hashOne } = await setup();
    const items = ["a", "b", "c", "d"].map((agentId) => ({ pairing: hashOne, agentId }));

    const reply = await putList(me.accessToken, { deviceId: DEVICE_ID, items });

    expect(reply.status).toBe(400);
    expect((reply.body as any).error.code).toBe("live_activity_list_too_long");
    expect(await count("live_activity_lists")).toBe(0);
  });

  it("格式不對 400;不是自己的裝置 404 device_not_found;不是自己的配對 404 pairing_not_found;沒登入 401", async () => {
    const { me, hashOne } = await setup();
    const other = await member("apple-user-2");
    const foreignKey = pairingKey();
    expect((await register(other.accessToken, foreignKey, { deviceId: "33333333-3333-4333-8333-333333333333", kinds: ["blocked"] })).status).toBe(201);
    const ok = { pairing: hashOne, agentId: "a" };

    expect((await putList(me.accessToken, { deviceId: DEVICE_ID, items: "nope" })).status).toBe(400);
    expect((await putList(me.accessToken, { deviceId: DEVICE_ID })).status).toBe(400);
    expect((await putList(me.accessToken, { deviceId: DEVICE_ID, items: [{ pairing: "xyz", agentId: "a" }] })).status).toBe(400);
    expect((await putList(me.accessToken, { deviceId: DEVICE_ID, items: [{ pairing: hashOne, agentId: "bad id!" }] })).status).toBe(400);
    expect((await putList(me.accessToken, { deviceId: DEVICE_ID, items: [{ ...ok, extra: 1 }] })).status).toBe(400);
    expect((await putList(me.accessToken, { deviceId: DEVICE_ID, items: [ok], other: 1 })).status).toBe(400);

    const device = await putList(me.accessToken, { deviceId: "99999999-9999-4999-8999-999999999999", items: [ok] });
    expect(device.status).toBe(404);
    expect((device.body as any).error.code).toBe("device_not_found");

    const pairing = await putList(me.accessToken, { deviceId: DEVICE_ID, items: [{ pairing: await hashOf(foreignKey), agentId: "a" }] });
    expect(pairing.status).toBe(404);
    expect((pairing.body as any).error.code).toBe("pairing_not_found");
    expect(await count("live_activity_lists")).toBe(0);

    expect((await api("PUT", "/v1/members/me/live-activity-list", { body: { deviceId: DEVICE_ID, items: [] } })).status).toBe(401);
  });
});

describe("清單模式的合成", () => {
  it("有清單的裝置只收清單內的項目(hidden 0),needsYou 只算清單內;沒送過清單的裝置維持自動挑選(最多 5 列)", async () => {
    const { me, keyOne, hashOne } = await setup();
    setNow(0);
    await putList(me.accessToken, { deviceId: DEVICE_ID, items: [{ pairing: hashOne, agentId: "run-1" }, { pairing: hashOne, agentId: "wait-1" }] });
    const timeline = [["run-1", "running"], ["wait-1", "waiting"], ["wait-2", "waiting"], ["x3", "running"], ["x4", "done"], ["x5", "running"], ["x6", "running"]] as const;
    for (const [index, [agentId, state]] of timeline.entries()) {
      setNow(index * 1000);
      await report(keyOne, agentId, state);
    }

    const listed = lastTo(TOKEN_A);
    expect(rowIdsTo(TOKEN_A)).toEqual(["wait-1", "run-1"]);
    expect(listed["content-state"].hidden).toBe(0);
    expect(listed["content-state"].needsYou).toBe(1);
    expect(listed.event).toBe("update");

    expect(rowIdsTo(TOKEN_B)).toHaveLength(5);
    expect(lastTo(TOKEN_B)["content-state"].hidden).toBe(2);
    expect(lastTo(TOKEN_B)["content-state"].needsYou).toBe(2);
  });

  it("送出清單時立刻推給這支裝置(只有它),清單內還沒回報的項目不出現;全部沒有有效列就結束", async () => {
    const { me, keyOne, hashOne } = await setup();
    setNow(0);
    await report(keyOne, "a", "running");
    const beforeB = callsTo(TOKEN_B).length;

    await putList(me.accessToken, { deviceId: DEVICE_ID, items: [{ pairing: hashOne, agentId: "a" }, { pairing: hashOne, agentId: "never-reported" }] });
    expect(rowIdsTo(TOKEN_A)).toEqual(["a"]);
    expect(callsTo(TOKEN_B)).toHaveLength(beforeB);

    await putList(me.accessToken, { deviceId: DEVICE_ID, items: [{ pairing: hashOne, agentId: "never-reported" }] });
    expect(lastTo(TOKEN_A).event).toBe("end");
  });

  it("空清單:結束這支裝置的活動,之後的回報不再推給它(不自動補),其他裝置不受影響", async () => {
    const { me, keyOne } = await setup();
    setNow(0);
    await report(keyOne, "a", "running");

    expect((await putList(me.accessToken, { deviceId: DEVICE_ID, items: [] })).status).toBe(204);
    expect(lastTo(TOKEN_A).event).toBe("end");
    const afterEnd = callsTo(TOKEN_A).length;

    await report(keyOne, "b", "waiting");
    expect(callsTo(TOKEN_A)).toHaveLength(afterEnd);
    expect(rowIdsTo(TOKEN_B)).toEqual(["b", "a"]);
  });

  it("沒被清單包含的回報不推給那支裝置", async () => {
    const { me, keyOne, hashOne } = await setup();
    setNow(0);
    await putList(me.accessToken, { deviceId: DEVICE_ID, items: [{ pairing: hashOne, agentId: "a" }] });
    const before = callsTo(TOKEN_A).length;

    await report(keyOne, "not-listed", "running");
    expect(callsTo(TOKEN_A)).toHaveLength(before);
    await report(keyOne, "a", "running");
    expect(callsTo(TOKEN_A)).toHaveLength(before + 1);
  });

  it("排序:需要你 → 進行中 → 完成", async () => {
    const { me, keyOne, hashOne } = await setup();
    await putList(me.accessToken, { deviceId: DEVICE_ID, items: ["d", "r", "w"].map((agentId) => ({ pairing: hashOne, agentId })) });
    setNow(0);
    await report(keyOne, "d", "done");
    await report(keyOne, "r", "running");
    await report(keyOne, "w", "waiting");

    expect(rowIdsTo(TOKEN_A)).toEqual(["w", "r", "d"]);
  });
});

describe("過期與清除", () => {
  it("Agent 列過期被清掉後清單項目仍保留,再次回報時自動回來;清單全部過期就結束", async () => {
    const { me, keyOne, hashOne } = await setup();
    setNow(0);
    await putList(me.accessToken, { deviceId: DEVICE_ID, items: [{ pairing: hashOne, agentId: "a" }, { pairing: hashOne, agentId: "b" }] });
    await report(keyOne, "a", "running");
    await report(keyOne, "b", "done");

    setNow(16 * MINUTE);
    await runScheduled();
    expect(rowIdsTo(TOKEN_A)).toEqual(["a"]);

    setNow(2 * HOUR);
    await runScheduled();
    expect(lastTo(TOKEN_A).event).toBe("end");
    expect(await count("live_activity_list_items")).toBe(2);

    setNow(3 * HOUR);
    await report(keyOne, "b", "running");
    expect(rowIdsTo(TOKEN_A)).toEqual(["b"]);
    expect(lastTo(TOKEN_A).event).toBe("update");
  });

  it("配對撤銷時,清單內該配對的項目一併清掉,其他項目保留", async () => {
    const { me, hashOne, hashTwo } = await setup();
    await putList(me.accessToken, { deviceId: DEVICE_ID, items: [{ pairing: hashOne, agentId: "a" }, { pairing: hashTwo, agentId: "b" }] });

    expect((await api("DELETE", `/v1/members/me/push-pairings/${hashOne}`, { accessToken: me.accessToken })).status).toBe(204);

    expect((await env.DB.prepare("SELECT key_hash FROM live_activity_list_items").all()).results).toEqual([{ key_hash: hashTwo }]);
  });

  it("DELETE live-activity-token 把這支裝置的清單一併清掉(回到沒送過清單的狀態)", async () => {
    const { me, keyOne, hashOne } = await setup();
    await putList(me.accessToken, { deviceId: DEVICE_ID, items: [{ pairing: hashOne, agentId: "a" }] });
    await putList(me.accessToken, { deviceId: OTHER_DEVICE_ID, items: [] });

    expect((await api("DELETE", `/v1/members/me/live-activity-token?deviceId=${DEVICE_ID}`, { accessToken: me.accessToken })).status).toBe(204);

    expect((await env.DB.prepare("SELECT device_id FROM live_activity_lists").all()).results).toEqual([{ device_id: OTHER_DEVICE_ID }]);
    expect(await count("live_activity_list_items")).toBe(0);
    await putToken(me.accessToken, DEVICE_ID, TOKEN_A);
    await report(keyOne, "zzz", "running");
    expect(rowIdsTo(TOKEN_A)).toContain("zzz");
  });

  it("裝置列刪除與會員刪除都連鎖清掉清單", async () => {
    const { me, hashOne } = await setup();
    await putList(me.accessToken, { deviceId: DEVICE_ID, items: [{ pairing: hashOne, agentId: "a" }] });
    await putList(me.accessToken, { deviceId: OTHER_DEVICE_ID, items: [] });

    await env.DB.prepare("DELETE FROM devices WHERE id = ?").bind(OTHER_DEVICE_ID).run();
    expect(await count("live_activity_lists")).toBe(1);
    expect((await api("DELETE", "/v1/members/me", { accessToken: me.accessToken })).status).toBe(204);

    expect(await count("live_activity_lists")).toBe(0);
    expect(await count("live_activity_list_items")).toBe(0);
  });
});

describe("送出清單時順手清掉過期列(#92 review)", () => {
  it("A 送清單時清掉的過期 Agent 在 B 的清單內,B 也要收到 end", async () => {
    const { me, keyOne, hashOne } = await setup();
    setNow(0);
    expect((await putList(me.accessToken, { deviceId: OTHER_DEVICE_ID, items: [{ pairing: hashOne, agentId: "x" }] })).status).toBe(204);
    await report(keyOne, "x", "running");
    await report(keyOne, "y", "waiting");
    const before = callsTo(TOKEN_B).length;

    setNow(3 * HOUR);
    expect((await putList(me.accessToken, { deviceId: DEVICE_ID, items: [{ pairing: hashOne, agentId: "y" }] })).status).toBe(204);

    expect(callsTo(TOKEN_B).length).toBe(before + 1);
    expect(lastTo(TOKEN_B).event).toBe("end");
    expect(rowIdsTo(TOKEN_A)).toEqual(["y"]);
  });

  it("沒有過期列時,A 送清單不打擾 B", async () => {
    const { me, keyOne, hashOne } = await setup();
    setNow(0);
    expect((await putList(me.accessToken, { deviceId: OTHER_DEVICE_ID, items: [{ pairing: hashOne, agentId: "x" }] })).status).toBe(204);
    await report(keyOne, "x", "running");
    const before = callsTo(TOKEN_B).length;

    setNow(MINUTE);
    expect((await putList(me.accessToken, { deviceId: DEVICE_ID, items: [{ pairing: hashOne, agentId: "x" }] })).status).toBe(204);

    expect(callsTo(TOKEN_B).length).toBe(before);
  });
});

describe("檢查後配對被撤銷", () => {
  it("寫入時 FK 失敗對應成 404 pairing_not_found,不是 500", async () => {
    const { me, hashOne } = await setup();
    const original = env.DB.batch.bind(env.DB);
    vi.spyOn(env.DB, "batch").mockImplementationOnce(async (statements) => {
      await env.DB.prepare("DELETE FROM push_pairings WHERE key_hash = ?").bind(hashOne).run();
      return original(statements);
    });

    const reply = await putList(me.accessToken, { deviceId: DEVICE_ID, items: [{ pairing: hashOne, agentId: "a" }] });

    expect(reply.status).toBe(404);
    expect((reply.body as any).error.code).toBe("pairing_not_found");
  });
});

describe("配對撤銷後卡片要更新(#92 review)", () => {
  async function seed() {
    const ctx = await setup();
    setNow(0);
    await putList(ctx.me.accessToken, { deviceId: DEVICE_ID, items: [{ pairing: ctx.hashOne, agentId: "a" }, { pairing: ctx.hashTwo, agentId: "b" }] });
    await putList(ctx.me.accessToken, { deviceId: OTHER_DEVICE_ID, items: [{ pairing: ctx.hashOne, agentId: "a" }] });
    await report(ctx.keyOne, "a", "running");
    await report(ctx.keyTwo, "b", "running");
    return ctx;
  }

  it("DELETE push-pairings:清單內還有有效列就推剩下的,清單內沒有了就推 end", async () => {
    const { me, hashOne } = await seed();
    const beforeA = callsTo(TOKEN_A).length;
    const beforeB = callsTo(TOKEN_B).length;

    expect((await api("DELETE", `/v1/members/me/push-pairings/${hashOne}`, { accessToken: me.accessToken })).status).toBe(204);

    expect(callsTo(TOKEN_A).length).toBe(beforeA + 1);
    expect(lastTo(TOKEN_A).event).toBe("update");
    expect(rowIdsTo(TOKEN_A)).toEqual(["b"]);
    expect(callsTo(TOKEN_B).length).toBe(beforeB + 1);
    expect(lastTo(TOKEN_B).event).toBe("end");
  });

  it("沒清單的裝置(自動挑選)少了被撤銷配對的列就更新", async () => {
    const me = await member();
    const keyOne = pairingKey();
    const keyTwo = pairingKey();
    expect((await register(me.accessToken, keyOne, { deviceId: DEVICE_ID, kinds: ["blocked"], name: "Mac mini" })).status).toBe(201);
    expect((await register(me.accessToken, keyTwo, { deviceId: DEVICE_ID, kinds: ["blocked"], name: "Studio" })).status).toBe(201);
    expect((await putToken(me.accessToken, DEVICE_ID, TOKEN_A)).status).toBe(204);
    setNow(0);
    await report(keyOne, "a", "running");
    await report(keyTwo, "b", "running");
    const before = callsTo(TOKEN_A).length;

    expect((await api("DELETE", `/v1/members/me/push-pairings/${await hashOf(keyOne)}`, { accessToken: me.accessToken })).status).toBe(204);

    expect(callsTo(TOKEN_A).length).toBe(before + 1);
    expect(rowIdsTo(TOKEN_A)).toEqual(["b"]);
  });

  it("DELETE push-devices/{deviceId}(遠端關閉):受影響的清單裝置收到更新", async () => {
    const { me } = await seed();
    const beforeB = callsTo(TOKEN_B).length;

    expect((await api("DELETE", `/v1/members/me/push-devices/${DEVICE_ID}`, { accessToken: me.accessToken })).status).toBe(204);

    expect(callsTo(TOKEN_B).length).toBe(beforeB + 1);
    expect(lastTo(TOKEN_B).event).toBe("end");
    expect(lastTo(TOKEN_A).event).toBe("end");
  });

  it("撤銷與清單、Agent 無關的配對不推", async () => {
    const { me } = await seed();
    const extra = pairingKey();
    expect((await register(me.accessToken, extra, { deviceId: OTHER_DEVICE_ID, kinds: ["blocked"], name: "Extra" })).status).toBe(201);
    const before = identityProviders.apnsCalls.length;

    expect((await api("DELETE", `/v1/members/me/push-pairings/${await hashOf(extra)}`, { accessToken: me.accessToken })).status).toBe(204);

    expect(identityProviders.apnsCalls.length).toBe(before);
  });
});
