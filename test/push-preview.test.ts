import { env } from "cloudflare:workers";
import { createExecutionContext, createMessageBatch, getQueueResult } from "cloudflare:test";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import worker from "../src/index";
import { identityProviders } from "./fakes";
import { blocked, hashOf, member, pairingKey, pairingsOf, patchPairing, push, register } from "./push-kinds-support";

/// 通知內文帶最後回覆的開頭(purrdr.server#70、purrdr.ios#953):選用欄位 `preview`、配對旗標 `includePreview`。
/// 只看外部行為:HTTP 請求與佇列訊息進,假 APNs 的請求、佇列訊息、D1 與 log 出。
/// 預覽不得被儲存或記錄;進推播佇列時只以密文存在。

const PREVIEW = "已完成:把登入頁的錯誤訊息改成中文";
const done = (key: string, extra: Record<string, unknown> = {}) => ({ key, workspace: "weather-app", status: "done", ...extra });

let enqueued: any[];
beforeEach(() => {
  enqueued = [];
  vi.spyOn(env.PUSH_QUEUE, "send").mockImplementation(async (body: unknown) => {
    enqueued.push(JSON.parse(JSON.stringify(body)));
    return {} as QueueSendResponse;
  });
});
afterEach(() => {
  vi.restoreAllMocks();
  env.PUSH_QUEUE_ENABLED = "false";
});

async function paired(options: { includePreview?: boolean } = {}) {
  const me = await member();
  const key = pairingKey();
  await register(me.accessToken, key, { kinds: ["blocked", "done"], ...(options.includePreview === undefined ? {} : { includePreview: options.includePreview }) });
  return { me, key, keyHash: await hashOf(key) };
}

async function consume(body: unknown, id = "message-1") {
  const batch = createMessageBatch("purrdr-push", [{ id, timestamp: Date.now(), attempts: 1, body }]);
  const ctx = createExecutionContext();
  await worker.queue!(batch, env as Env, ctx);
  return getQueueResult(batch, ctx);
}

describe("includePreview 旗標", () => {
  it("預設關;註冊可帶,PATCH 可改,GET 回得出來", async () => {
    const { me, keyHash } = await paired();
    expect((await pairingsOf(me.accessToken)).body.pairings[0].includePreview).toBe(false);

    const patched = await patchPairing(me.accessToken, keyHash, { includePreview: true });
    expect(patched.status).toBe(200);
    expect(patched.body.pairing.includePreview).toBe(true);
    expect((await pairingsOf(me.accessToken)).body.pairings[0].includePreview).toBe(true);

    const other = await paired({ includePreview: true });
    expect((await pairingsOf(other.me.accessToken)).body.pairings[0].includePreview).toBe(true);
  });

  it("再註冊沒帶就保留原值;不是布林 400", async () => {
    const { me, key, keyHash } = await paired({ includePreview: true });
    await register(me.accessToken, key);
    expect((await pairingsOf(me.accessToken)).body.pairings[0].includePreview).toBe(true);

    expect((await patchPairing(me.accessToken, keyHash, { includePreview: "yes" })).status).toBe(400);
    expect((await register(me.accessToken, pairingKey(), { includePreview: 1 })).status).toBe(400);
  });
});

describe("POST /v1/push 的 preview(佇列關閉,直接送)", () => {
  it("旗標開著:alert.body 用 preview,loc-key 保留", async () => {
    const { key } = await paired({ includePreview: true });

    expect((await push(done(key, { preview: PREVIEW }))).body).toEqual({ delivered: true });
    expect((await push({ ...blocked(key), preview: "要不要刪掉舊的設定檔?" })).body).toEqual({ delivered: true });

    const [finished, needsYou] = identityProviders.apnsCalls.map((call) => call.payload.aps.alert);
    expect(finished.body).toBe(PREVIEW);
    expect(finished["loc-key"]).toBe("An agent finished.");
    expect(needsYou.body).toBe("要不要刪掉舊的設定檔?");
    expect(needsYou["loc-key"]).toBe("An agent needs you.");
  });

  it("旗標關著:帶了也忽略,payload 與沒帶一樣", async () => {
    const { key } = await paired();
    await push(done(key, { preview: PREVIEW }));
    expect(identityProviders.apnsCalls[0]!.payload.aps.alert).not.toHaveProperty("body");
    expect(JSON.stringify(identityProviders.apnsCalls[0]!.payload)).not.toContain(PREVIEW);
  });

  it("驗證:最長 100 字元、控制字元換成空白、空的當成沒帶、型別要對", async () => {
    const { key } = await paired({ includePreview: true });
    expect((await push(done(key, { preview: "好".repeat(101) }))).status).toBe(400);
    expect((await push(done(key, { preview: 42 }))).status).toBe(400);
    expect((await push(done(key, { preview: null }))).status).toBe(400);
    expect((await push(done(key, { preview: "好".repeat(100) }))).status).toBe(200);

    identityProviders.apnsCalls.length = 0;
    await push(done(key, { preview: "  第一行\n第二行\t結尾  " }));
    expect(identityProviders.apnsCalls[0]!.payload.aps.alert.body).toBe("第一行 第二行 結尾");

    identityProviders.apnsCalls.length = 0;
    await push(done(key, { preview: " \n " }));
    expect(identityProviders.apnsCalls[0]!.payload.aps.alert).not.toHaveProperty("body");
  });

  it("只有 done 與 blocked 收 preview,其他種類帶了就 400", async () => {
    const { key } = await paired({ includePreview: true });
    expect((await push({ key, workspace: "w", status: "stuck", preview: PREVIEW })).status).toBe(400);
    expect((await push({ key, workspace: "w", status: "reminder", preview: PREVIEW })).status).toBe(400);
    expect((await push({ key, workspace: "w", status: "queue_paused", pane: "w2:p1", preview: PREVIEW })).status).toBe(400);
    expect((await push({ key, event: "host_service_update_available", preview: PREVIEW })).status).toBe(400);
    expect((await push({ key, status: "usage", agent: "claude", threshold: 80, resetsAt: 1893456000, preview: PREVIEW })).status).toBe(400);
  });
});

describe("推播佇列:預覽只以密文存在", () => {
  beforeEach(() => {
    env.PUSH_QUEUE_ENABLED = "true";
  });

  it("入佇列的訊息沒有明文預覽,只有密文;消費端解密後送出 alert.body", async () => {
    const { key } = await paired({ includePreview: true });

    expect((await push(done(key, { preview: PREVIEW }))).body).toEqual({ delivered: true });

    expect(enqueued).toHaveLength(1);
    const serialized = JSON.stringify(enqueued[0]);
    expect(serialized).not.toContain(PREVIEW);
    expect(serialized).not.toContain("已完成");
    expect(enqueued[0].push).not.toHaveProperty("preview");
    expect(typeof enqueued[0].push.previewSealed).toBe("string");
    expect(identityProviders.apnsCalls).toHaveLength(0);

    expect((await consume(enqueued[0])).explicitAcks).toContain("message-1");
    expect(identityProviders.apnsCalls[0]!.payload.aps.alert.body).toBe(PREVIEW);
    expect(identityProviders.apnsCalls[0]!.payload.aps.alert["loc-key"]).toBe("An agent finished.");
  });

  it("同一則預覽每次加密的密文都不同(隨機 IV)", async () => {
    const { key } = await paired({ includePreview: true });
    await push(done(key, { preview: PREVIEW }));
    await push(done(key, { preview: PREVIEW, workspace: "other" }));
    expect(enqueued[0].push.previewSealed).not.toBe(enqueued[1].push.previewSealed);
  });

  it("旗標關著:佇列訊息沒有預覽(明文與密文都沒有)", async () => {
    const { key } = await paired();
    await push(done(key, { preview: PREVIEW }));
    expect(enqueued).toHaveLength(1);
    expect(enqueued[0].push).not.toHaveProperty("previewSealed");
    expect(JSON.stringify(enqueued)).not.toContain(PREVIEW);
  });

  it("排隊期間使用者關掉旗標:消費端不帶預覽", async () => {
    const { me, key, keyHash } = await paired({ includePreview: true });
    await push(done(key, { preview: PREVIEW }));
    await patchPairing(me.accessToken, keyHash, { includePreview: false });

    await consume(enqueued[0]);

    expect(identityProviders.apnsCalls).toHaveLength(1);
    expect(identityProviders.apnsCalls[0]!.payload.aps.alert).not.toHaveProperty("body");
  });

  it("密文解不開(被竄改、換成別組配對、金鑰換過):退回固定文字,通知照送", async () => {
    const { me, key } = await paired({ includePreview: true });
    await push(done(key, { preview: PREVIEW }));
    const sealed: string = enqueued[0].push.previewSealed;
    const copy = () => ({ ...structuredClone(enqueued[0]), id: crypto.randomUUID() });
    const tampered = copy();
    tampered.push.previewSealed = sealed.slice(0, -4) + (sealed.endsWith("AAAA") ? "BBBB" : "AAAA");
    await consume(tampered, "m-tampered");
    expect(identityProviders.apnsCalls).toHaveLength(1);
    expect(identityProviders.apnsCalls.at(-1)!.payload.aps.alert).not.toHaveProperty("body");

    // 密文綁定配對雜湊:搬到同一會員另一組(旗標也開著的)配對解不開,退回固定文字
    const otherKey = pairingKey();
    await register(me.accessToken, otherKey, { kinds: ["blocked", "done"], includePreview: true });
    const moved = copy();
    moved.keyHash = await hashOf(otherKey);
    const before = identityProviders.apnsCalls.length;
    expect((await consume(moved, "m-moved")).explicitAcks).toContain("m-moved");
    expect(identityProviders.apnsCalls.length).toBe(before + 1);
    expect(identityProviders.apnsCalls.at(-1)!.payload.aps.alert).not.toHaveProperty("body");

    const original = env.ACCESS_TOKEN_SECRET;
    env.ACCESS_TOKEN_SECRET = "a-different-secret-after-rotation";
    try {
      const before = identityProviders.apnsCalls.length;
      await consume(copy(), "m-rotated");
      expect(identityProviders.apnsCalls.length).toBe(before + 1);
    } finally {
      env.ACCESS_TOKEN_SECRET = original;
    }
    expect(identityProviders.apnsCalls.at(-1)!.payload.aps.alert).not.toHaveProperty("body");
    expect(identityProviders.apnsCalls.at(-1)!.payload.aps.alert["loc-key"]).toBe("An agent finished.");
  });
});

describe("投遞失敗與重試也不留預覽", () => {
  it("APNs 暫時失敗:失敗紀錄與 log 沒有預覽,重試成功後仍送出 alert.body(blocked 也是)", async () => {
    env.PUSH_QUEUE_ENABLED = "true";
    const logs = [vi.spyOn(console, "log"), vi.spyOn(console, "warn"), vi.spyOn(console, "error")];
    const { key } = await paired({ includePreview: true });
    await push({ ...blocked(key), preview: PREVIEW });
    identityProviders.apnsReplies.push({ status: 503, reason: "ServiceUnavailable" });

    const first = await consume(enqueued[0], "m-fail");
    expect(first.retryMessages).toHaveLength(1);
    const failures = await env.DB.prepare("SELECT * FROM push_delivery_failures").all();
    expect(failures.results).toHaveLength(1);
    expect(JSON.stringify(failures.results)).not.toContain(PREVIEW);

    await consume(enqueued[0], "m-fail");
    expect(identityProviders.apnsCalls.at(-1)!.payload.aps.alert.body).toBe(PREVIEW);
    expect(identityProviders.apnsCalls.at(-1)!.payload.aps.alert["loc-key"]).toBe("An agent needs you.");
    for (const spy of logs) {
      expect(JSON.stringify(spy.mock.calls)).not.toContain(PREVIEW);
    }
  });

  it("「完成」關、「長時間工作完成」開:改送長時間版,同樣帶預覽", async () => {
    const me = await member();
    const key = pairingKey();
    await register(me.accessToken, key, { kinds: ["long_work_done"], includePreview: true });
    await push(done(key, { workSeconds: 900, preview: PREVIEW }));
    const alert = identityProviders.apnsCalls[0]!.payload.aps.alert;
    expect(alert["loc-key"]).toBe("An agent finished a long task.");
    expect(alert.body).toBe(PREVIEW);
  });
});

describe("不儲存、不記錄", () => {
  it("預覽不出現在 D1 任何資料表,也不出現在任何 log(佇列開或關)", async () => {
    const logs = [vi.spyOn(console, "log"), vi.spyOn(console, "info"), vi.spyOn(console, "warn"), vi.spyOn(console, "error"), vi.spyOn(console, "debug")];
    const { key } = await paired({ includePreview: true });
    await push(done(key, { preview: PREVIEW }));
    env.PUSH_QUEUE_ENABLED = "true";
    await push(done(key, { preview: PREVIEW, workspace: "other" }));
    await consume(enqueued[0]);
    await push({ key: "zz", workspace: "w", status: "done", preview: PREVIEW });

    const tables = await env.DB.prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%' AND name NOT LIKE '_cf_%'").all<{ name: string }>();
    for (const { name } of tables.results) {
      const rows = await env.DB.prepare(`SELECT * FROM "${name}"`).all();
      expect(JSON.stringify(rows.results), name).not.toContain(PREVIEW);
    }
    for (const spy of logs) {
      expect(JSON.stringify(spy.mock.calls)).not.toContain(PREVIEW);
    }
  });
});
