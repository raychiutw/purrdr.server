import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { env } from "cloudflare:workers";
import { createExecutionContext, createMessageBatch } from "cloudflare:test";
import worker from "../src/index";
import { identityProviders } from "./fakes";
import { blocked, hashOf, member, pairingKey, push, register } from "./push-kinds-support";

/// status 推播的新版面(purrdr.server#91):標題 = Tab(沒有就 workspace)、副標題 = 主機 · workspace、內文 loc-args 帶 Agent 種類。

const alertOf = () => identityProviders.apnsCalls.at(-1)!.payload.aps.alert;

async function paired(name: string | null = "Mac mini", kinds = ["blocked", "done", "stuck", "reminder"]) {
  const me = await member();
  const key = pairingKey();
  await register(me.accessToken, key, { kinds, ...(name === null ? {} : { name }) });
  return key;
}

describe("status 推播的標題、副標題與 Agent", () => {
  it("有 tab、主機、agent:標題 Tab、副標題「主機 · workspace」、內文用帶參數的 loc-key", async () => {
    const key = await paired();
    expect((await push({ ...blocked(key), tab: "Claude", agent: "claude" })).body).toEqual({ delivered: true });
    expect(alertOf()).toEqual({ title: "Claude", subtitle: "Mac mini · weather-app", "loc-key": "%@ needs you.", "loc-args": ["claude"] });
  });

  it("各狀態的帶參數 loc-key", async () => {
    const key = await paired();
    const keys: Record<string, string> = { blocked: "%@ needs you.", done: "%@ finished.", stuck: "%@ may be stuck.", reminder: "%@ is still waiting for you." };
    for (const [status, locKey] of Object.entries(keys)) {
      await push({ key, workspace: "weather-app", status, pane: "w2:p1", tab: "T", agent: "codex" });
      expect(alertOf()["loc-key"]).toBe(locKey);
      expect(alertOf()["loc-args"]).toEqual(["codex"]);
    }
  });

  it("沒有 tab:標題退回 workspace,副標題只有主機(不重複 workspace)", async () => {
    const key = await paired();
    await push({ ...blocked(key), agent: "claude" });
    expect(alertOf()).toEqual({ title: "weather-app", subtitle: "Mac mini", "loc-key": "%@ needs you.", "loc-args": ["claude"] });
  });

  it("沒有主機名稱:副標題只放 workspace", async () => {
    const key = await paired(null);
    await push({ ...blocked(key), tab: "Claude" });
    expect(alertOf()).toEqual({ title: "Claude", subtitle: "weather-app", "loc-key": "An agent needs you." });
  });

  it("沒有 agent:沿用不帶參數的 loc-key", async () => {
    const key = await paired();
    await push({ ...blocked(key), tab: "Claude" });
    expect(alertOf()["loc-key"]).toBe("An agent needs you.");
    expect(alertOf()).not.toHaveProperty("loc-args");
  });

  it("長時間工作完成也帶 agent", async () => {
    const key = await paired("Mac mini", ["long_work_done"]);
    await push({ key, workspace: "weather-app", status: "done", pane: "w2:p1", workSeconds: 700, tab: "T", agent: "claude" });
    expect(alertOf()["loc-key"]).toBe("%@ finished a long task.");
    expect(alertOf()["loc-args"]).toEqual(["claude"]);
  });

  it("預覽開啟:body 是預覽,loc-key 保留", async () => {
    const me = await member();
    const key = pairingKey();
    await register(me.accessToken, key, { kinds: ["done"], includePreview: true, name: "Mac mini" });
    await push({ key, workspace: "weather-app", status: "done", pane: "w2:p1", tab: "T", agent: "claude", preview: "好了" });
    expect(alertOf()).toMatchObject({ body: "好了", "loc-key": "%@ finished.", "loc-args": ["claude"] });
  });

  it("queue_paused 版面不變", async () => {
    const key = await paired("Mac mini", ["queue_paused"]);
    await push({ key, workspace: "weather-app", status: "queue_paused", pane: "w2:p1", tab: "Claude", agent: "claude" });
    expect(alertOf()).toEqual({ title: "weather-app", subtitle: "Mac mini", "loc-key": "Queue paused in %@.", "loc-args": ["Claude"] });
  });

  it("agent 格式不對回 400", async () => {
    const key = await paired();
    for (const agent of ["Claude!", "", 5, "x".repeat(33)]) {
      expect((await push({ ...blocked(key), agent })).status).toBe(400);
    }
  });

  it("thread-id 仍只看配對與 workspace", async () => {
    const key = await paired();
    await push({ ...blocked(key), tab: "A", agent: "claude" });
    const a = identityProviders.apnsCalls.at(-1)!.payload.aps["thread-id"];
    await push({ ...blocked(key), tab: "B" });
    expect(identityProviders.apnsCalls.at(-1)!.payload.aps["thread-id"]).toBe(a);
  });
});

describe("佇列相容", () => {
  beforeEach(() => {
    env.PUSH_QUEUE_ENABLED = "true";
  });
  afterEach(() => {
    vi.restoreAllMocks();
    env.PUSH_QUEUE_ENABLED = "false";
  });

  it("入佇列的訊息帶 agent;沒有 agent 欄位的舊訊息照樣送得出去", async () => {
    const sent: any[] = [];
    vi.spyOn(env.PUSH_QUEUE, "send").mockImplementation(async (body: unknown) => {
      sent.push(JSON.parse(JSON.stringify(body)));
      return {} as QueueSendResponse;
    });
    const key = await paired();
    await push({ ...blocked(key), tab: "Claude", agent: "claude" });
    expect(sent[0].push).toMatchObject({ agent: "claude", tab: "Claude" });

    const old = { id: "old-1", keyHash: await hashOf(key), push: { kind: "status", workspace: "weather-app", status: "blocked", pane: "w2:p1", tab: null, workSeconds: null }, expiresAt: Date.now() + 60_000 };
    identityProviders.apnsCalls.length = 0;
    const batch = createMessageBatch("purrdr-push", [{ id: "old-1", timestamp: Date.now(), attempts: 1, body: old }]);
    await worker.queue!(batch, env as Env, createExecutionContext());
    expect(alertOf()).toEqual({ title: "weather-app", subtitle: "Mac mini", "loc-key": "An agent needs you." });
  });
});
