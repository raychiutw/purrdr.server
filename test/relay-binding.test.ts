import { env } from "cloudflare:workers";
import { describe, expect, it } from "vitest";
import { api, signInWithApple } from "./fakes";

/// 會員綁定 Cloudflare 帳號(purrdr.server#98、ADR-0021):綁定、權杖回報、解綁,以及發中繼憑證用會員的中繼網址。
/// 全部從 HTTP 入口驗證;後台只存非機密資料。

let sequence = 0;
const ACCOUNT_A = "a".repeat(32);
const ACCOUNT_B = "b".repeat(32);
const RELAY_URL_A = "wss://purrdr-relay.member-a.workers.dev";

async function member() {
  sequence += 1;
  const signIn = await signInWithApple(`apple-binding-${sequence}`);
  const id = signIn.body.member.id as string;
  const accessToken = signIn.body.accessToken as string;
  const deviceId = `device-binding-${sequence}`;
  const now = Date.now();
  await env.DB.prepare("INSERT INTO devices (id, member_id, platform, created_at, last_seen_at) VALUES (?, ?, 'ios', ?, ?)")
    .bind(deviceId, id, now, now)
    .run();
  return { id, accessToken, deviceId };
}

type Member = Awaited<ReturnType<typeof member>>;

function bind(me: Member, extra: Record<string, unknown> = {}) {
  return api("PUT", "/v1/members/me/relay-binding", {
    accessToken: me.accessToken,
    body: { accountId: ACCOUNT_A, relayUrl: RELAY_URL_A, relayVersion: "1.0.0", deviceId: me.deviceId, ...extra },
  });
}

function status(me: Member) {
  return api("GET", "/v1/members/me/relay-binding", { accessToken: me.accessToken });
}

function reportToken(me: Member, extra: Record<string, unknown> = {}) {
  return api("POST", "/v1/members/me/relay-binding/tokens", {
    accessToken: me.accessToken,
    body: { tokenId: "token-1", expiresAt: "2027-01-01T00:00:00.000Z", deviceId: me.deviceId, ...extra },
  });
}

async function pairingTickets(me: Member) {
  const key = [...crypto.getRandomValues(new Uint8Array(32))].map((byte) => byte.toString(16).padStart(2, "0")).join("");
  const digest = await crypto.subtle.digest("SHA-256", new Uint8Array(key.match(/../g)!.map((pair) => parseInt(pair, 16))));
  const keyHash = [...new Uint8Array(digest)].map((byte) => byte.toString(16).padStart(2, "0")).join("");
  const registered = await api("POST", "/v1/members/me/relay-pairings", { accessToken: me.accessToken, body: { keyHash } });
  expect(registered.status).toBe(201);
  const app = await api("POST", "/v1/members/me/relay-tickets", { accessToken: me.accessToken, body: { keyHash, deviceId: me.deviceId } });
  const host = await api("POST", "/v1/relay/host-ticket", { body: { key } });
  return { app, host };
}

describe("綁定與查詢", () => {
  it("沒綁定時查詢回 binding: null", async () => {
    const me = await member();

    const response = await status(me);

    expect(response.status).toBe(200);
    expect(response.body).toEqual({ binding: null });
  });

  it("綁定後回傳帳號 ID、中繼網址、版本、上次更新的裝置與時間;查詢得到同樣內容", async () => {
    const me = await member();

    const bound = await bind(me);
    const queried = await status(me);

    expect(bound.status).toBe(200);
    expect(bound.body.binding).toMatchObject({
      accountId: ACCOUNT_A,
      relayUrl: RELAY_URL_A,
      relayVersion: "1.0.0",
      updatedDeviceId: me.deviceId,
      sharedWithOtherMembers: false,
      tokens: [],
    });
    expect(typeof bound.body.binding.updatedAt).toBe("string");
    expect(queried.body).toEqual(bound.body);
  });

  it("更新綁定:同帳號只更新版本與裝置;換帳號會清掉舊帳號的權杖清單", async () => {
    const me = await member();
    await bind(me);
    await reportToken(me);

    const upgraded = await bind(me, { relayVersion: "1.1.0" });
    expect(upgraded.body.binding.relayVersion).toBe("1.1.0");
    expect(upgraded.body.binding.tokens).toHaveLength(1);

    const moved = await bind(me, { accountId: ACCOUNT_B, relayUrl: "wss://purrdr-relay.member-b.workers.dev" });
    expect(moved.body.binding.accountId).toBe(ACCOUNT_B);
    expect(moved.body.binding.relayUrl).toBe("wss://purrdr-relay.member-b.workers.dev");
    expect(moved.body.binding.tokens).toEqual([]);
  });

  it("解綁後查詢回 null,冪等;其他會員不受影響", async () => {
    const me = await member();
    const other = await member();
    await bind(me);
    await bind(other, { accountId: ACCOUNT_B });

    const first = await api("DELETE", "/v1/members/me/relay-binding", { accessToken: me.accessToken });
    const again = await api("DELETE", "/v1/members/me/relay-binding", { accessToken: me.accessToken });

    expect(first.status).toBe(204);
    expect(again.status).toBe(204);
    expect((await status(me)).body).toEqual({ binding: null });
    expect((await status(other)).body.binding.accountId).toBe(ACCOUNT_B);
  });

  it("欄位不合規格回 400:帳號 ID、中繼網址、版本、裝置 ID", async () => {
    const me = await member();

    for (const bad of [
      { accountId: "not-hex" },
      { accountId: ACCOUNT_A.toUpperCase() },
      { relayUrl: "https://purrdr-relay.member-a.workers.dev" },
      { relayUrl: "wss://purrdr-relay.member-a.workers.dev/path" },
      { relayVersion: "" },
      { relayVersion: "x".repeat(65) },
      { deviceId: "bad device!" },
    ]) {
      expect((await bind(me, bad)).status).toBe(400);
    }
    expect((await status(me)).body).toEqual({ binding: null });
  });

  it.each([
    ["ws 明文", "ws://purrdr-relay.member-a.workers.dev"],
    ["帶 query", "wss://purrdr-relay.member-a.workers.dev/?x=1"],
    ["帶 fragment", "wss://purrdr-relay.member-a.workers.dev/#x"],
    ["帶帳密", "wss://user:pass@purrdr-relay.member-a.workers.dev"],
    ["不是網址", "purrdr-relay.member-a.workers.dev"],
  ])("中繼網址不合規格(%s)回 400", async (_name, relayUrl) => {
    const me = await member();

    expect((await bind(me, { relayUrl })).status).toBe(400);
  });

  it("中繼網址尾端只有一個斜線時照根路徑存成不帶路徑的網域", async () => {
    const me = await member();

    const response = await bind(me, { relayUrl: "wss://purrdr-relay.member-a.workers.dev/" });

    expect(response.body.binding.relayUrl).toBe(RELAY_URL_A);
  });

  it("不是自己的裝置回 404 device_not_found;沒帶存取權杖回 401", async () => {
    const me = await member();
    const other = await member();

    const foreign = await bind(me, { deviceId: other.deviceId });
    const anonymous = await api("PUT", "/v1/members/me/relay-binding", { body: { accountId: ACCOUNT_A, relayUrl: RELAY_URL_A, relayVersion: "1", deviceId: me.deviceId } });

    expect(foreign.status).toBe(404);
    expect(foreign.body.error.code).toBe("device_not_found");
    expect(anonymous.status).toBe(401);
  });
});

describe("同一個 Cloudflare 帳號是否還有其他會員綁定", () => {
  it("綁定與查詢都回 sharedWithOtherMembers;對方解綁後變回 false", async () => {
    const me = await member();
    const family = await member();

    expect((await bind(me)).body.binding.sharedWithOtherMembers).toBe(false);
    const second = await bind(family);
    expect(second.body.binding.sharedWithOtherMembers).toBe(true);
    expect((await status(me)).body.binding.sharedWithOtherMembers).toBe(true);

    await api("DELETE", "/v1/members/me/relay-binding", { accessToken: family.accessToken });

    expect((await status(me)).body.binding.sharedWithOtherMembers).toBe(false);
  });

  it("別的帳號的會員不算", async () => {
    const me = await member();
    const stranger = await member();
    await bind(stranger, { accountId: ACCOUNT_B });

    expect((await bind(me)).body.binding.sharedWithOtherMembers).toBe(false);
  });
});

describe("權杖回報", () => {
  it("回報權杖 ID、到期日與裝置;同一權杖 ID 只記一筆(更新到期日與裝置)", async () => {
    const me = await member();
    await bind(me);

    const first = await reportToken(me);
    const second = await reportToken(me, { expiresAt: "2027-06-01T00:00:00.000Z" });
    const other = await reportToken(me, { tokenId: "token-2", expiresAt: null });

    expect(first.status).toBe(200);
    expect(second.status).toBe(200);
    expect(other.status).toBe(200);
    const tokens = (await status(me)).body.binding.tokens;
    expect(tokens).toHaveLength(2);
    expect(tokens).toContainEqual(expect.objectContaining({ tokenId: "token-1", expiresAt: "2027-06-01T00:00:00.000Z", deviceId: me.deviceId }));
    expect(tokens).toContainEqual(expect.objectContaining({ tokenId: "token-2", expiresAt: null }));
    const rows = await env.DB.prepare("SELECT COUNT(*) AS count FROM relay_tokens WHERE member_id = ?").bind(me.id).first<{ count: number }>();
    expect(rows?.count).toBe(2);
  });

  it("沒綁定時回 409 relay_not_bound;欄位不合規格回 400", async () => {
    const me = await member();

    const unbound = await reportToken(me);
    await bind(me);
    const badId = await reportToken(me, { tokenId: "" });
    const badExpiry = await reportToken(me, { expiresAt: "not-a-date" });

    expect(unbound.status).toBe(409);
    expect(unbound.body.error.code).toBe("relay_not_bound");
    expect(badId.status).toBe(400);
    expect(badExpiry.status).toBe(400);
  });

  it("解綁後權杖清單一併清掉,重新綁定是空的", async () => {
    const me = await member();
    await bind(me);
    await reportToken(me);

    await api("DELETE", "/v1/members/me/relay-binding", { accessToken: me.accessToken });
    const rebound = await bind(me);

    expect(rebound.body.binding.tokens).toEqual([]);
  });

  it("後台不存 Cloudflare API 權杖本身:回報多帶的 token 欄位不會寫進資料庫", async () => {
    const me = await member();
    await bind(me);

    await reportToken(me, { token: "cf-secret-api-token-value" });

    const dump = JSON.stringify(await env.DB.prepare("SELECT * FROM relay_tokens").all());
    expect(dump).not.toContain("cf-secret-api-token-value");
  });
});

describe("發中繼憑證的中繼網址", () => {
  it("已綁定:app 與主機服務的回應都用會員的中繼網址", async () => {
    const me = await member();
    await bind(me);

    const { app, host } = await pairingTickets(me);

    expect(app.status).toBe(200);
    expect(host.status).toBe(200);
    expect(app.body.relayUrl).toBe(RELAY_URL_A);
    expect(host.body.relayUrl).toBe(RELAY_URL_A);
  });

  it("沒綁定:仍發憑證但不回 relayUrl(主機呈現「還沒開通」),也不看舊的 RELAY_URL 設定", async () => {
    const me = await member();

    const { app, host } = await pairingTickets(me);

    expect(app.status).toBe(200);
    expect(Object.keys(app.body).sort()).toEqual(["expiresAt", "ticket"]);
    expect(Object.keys(host.body).sort()).toEqual(["expiresAt", "ticket"]);
  });

  it("解綁後不再回 relayUrl;換帳號後回新的中繼網址", async () => {
    const me = await member();
    await bind(me);
    const { app } = await pairingTickets(me);
    expect(app.body.relayUrl).toBe(RELAY_URL_A);

    await api("DELETE", "/v1/members/me/relay-binding", { accessToken: me.accessToken });
    const unbound = await pairingTickets(me);
    expect("relayUrl" in unbound.app.body).toBe(false);

    await bind(me, { accountId: ACCOUNT_B, relayUrl: "wss://purrdr-relay.member-b.workers.dev" });
    const rebound = await pairingTickets(me);
    expect(rebound.host.body.relayUrl).toBe("wss://purrdr-relay.member-b.workers.dev");
  });

  it("不需要營運者開通、也不檢查每日額度", async () => {
    const me = await member();
    await bind(me);
    await env.DB.prepare("UPDATE members SET relay_mode = 0, daily_relay_limit = 0 WHERE id = ?").bind(me.id).run();

    const { app, host } = await pairingTickets(me);

    expect(app.status).toBe(200);
    expect(host.status).toBe(200);
  });
});

describe("刪除會員", () => {
  it("清掉綁定與權杖清單", async () => {
    const me = await member();
    await bind(me);
    await reportToken(me);

    const deletion = await api("DELETE", "/v1/members/me", { accessToken: me.accessToken });

    expect(deletion.status).toBe(204);
    const bindings = await env.DB.prepare("SELECT COUNT(*) AS count FROM relay_bindings WHERE member_id = ?").bind(me.id).first<{ count: number }>();
    const tokens = await env.DB.prepare("SELECT COUNT(*) AS count FROM relay_tokens WHERE member_id = ?").bind(me.id).first<{ count: number }>();
    expect(bindings?.count).toBe(0);
    expect(tokens?.count).toBe(0);
  });
});
