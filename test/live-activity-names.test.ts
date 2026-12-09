import { env } from "cloudflare:workers";
import { afterEach, describe, expect, it, vi } from "vitest";
import { api, identityProviders } from "./fakes";
import { DEVICE_ID, hashOf, member, pairingKey, register } from "./push-kinds-support";

/// 即時動態的 workspace、tab 名稱(purrdr.server#91、purrdr.ios#1215):選填、覆蓋式更新,存進 D1、帶進 content-state;缺值整個欄位省略。

const T0 = 1_800_000_000_000;
const ACTIVITY_TOKEN = "c3".repeat(32);

afterEach(() => {
  vi.restoreAllMocks();
});

async function setup() {
  vi.spyOn(Date, "now").mockReturnValue(T0);
  const me = await member();
  const key = pairingKey();
  expect((await register(me.accessToken, key, { deviceId: DEVICE_ID, kinds: ["blocked"], name: "Mac mini" })).status).toBe(201);
  expect((await api("PUT", "/v1/members/me/live-activity-token", { accessToken: me.accessToken, body: { deviceId: DEVICE_ID, pushToken: ACTIVITY_TOKEN, environment: "production" } })).status).toBe(204);
  return { key, keyHash: await hashOf(key) };
}

const report = (key: string, extra: Record<string, unknown> = {}) =>
  api("POST", "/v1/live-activity", { body: { key, agentId: "agent-1", agent: "claude", state: "running", ...extra } });
const lastRow = () => {
  const call = identityProviders.apnsCalls.filter((c) => c.headers["apns-push-type"] === "liveactivity").at(-1)!;
  return ((call.payload.aps as any)["content-state"].rows as Array<Record<string, unknown>>)[0]!;
};
const stored = (keyHash: string) =>
  env.DB.prepare("SELECT workspace, tab FROM live_activity_agents WHERE key_hash = ?").bind(keyHash).first<{ workspace: string | null; tab: string | null }>();

describe("即時動態的 workspace、tab", () => {
  it("帶了就存起來,content-state 的列多出 workspace、tab,其他欄位與順序不變", async () => {
    const { key, keyHash } = await setup();

    expect((await report(key, { workspace: "weather-app", tab: "Claude" })).status).toBe(200);

    expect(await stored(keyHash)).toEqual({ workspace: "weather-app", tab: "Claude" });
    expect(Object.keys(lastRow())).toEqual(["id", "agent", "state", "host", "pairing", "approvalId", "updatedAt", "workspace", "tab"]);
    expect(lastRow()).toMatchObject({ workspace: "weather-app", tab: "Claude" });
  });

  it("沒帶:欄位整個省略(不送空字串或 null),D1 是 NULL", async () => {
    const { key, keyHash } = await setup();

    await report(key);

    expect(Object.keys(lastRow())).toEqual(["id", "agent", "state", "host", "pairing", "approvalId", "updatedAt"]);
    expect(await stored(keyHash)).toEqual({ workspace: null, tab: null });
  });

  it("覆蓋式更新:下一次沒帶就清成 NULL;只帶其中一個只出現那一個", async () => {
    const { key, keyHash } = await setup();

    await report(key, { workspace: "weather-app", tab: "Claude" });
    await report(key, { workspace: "weather-app" });
    expect(await stored(keyHash)).toEqual({ workspace: "weather-app", tab: null });
    expect(lastRow()).not.toHaveProperty("tab");

    await report(key);
    expect(await stored(keyHash)).toEqual({ workspace: null, tab: null });
  });

  it("清理:控制字元換空白、修頭尾;空字串與 null 當沒帶", async () => {
    const { key, keyHash } = await setup();

    await report(key, { workspace: "  my\napp  ", tab: "   " });
    expect(await stored(keyHash)).toEqual({ workspace: "my app", tab: null });

    await report(key, { workspace: null, tab: null });
    expect(await stored(keyHash)).toEqual({ workspace: null, tab: null });
  });

  it("不是字串或超過 100 字元回 400,不寫入", async () => {
    const { key, keyHash } = await setup();

    expect((await report(key, { workspace: 5 })).status).toBe(400);
    expect((await report(key, { tab: "x".repeat(101) })).status).toBe(400);
    expect((await report(key, { workspace: "x".repeat(101) })).status).toBe(400);
    expect((await report(key, { tab: "字".repeat(100) })).status).toBe(200);
    expect(await stored(keyHash)).toEqual({ workspace: null, tab: "字".repeat(100) });
  });

  it("名稱不進錯誤訊息", async () => {
    const { key } = await setup();
    const response = await report(key, { tab: "secret-name".repeat(20) });
    expect(response.status).toBe(400);
    expect(JSON.stringify(response.body)).not.toContain("secret-name");
  });
});
