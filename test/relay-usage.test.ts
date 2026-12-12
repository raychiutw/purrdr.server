import { env } from "cloudflare:workers";
import { afterEach, describe, expect, it, vi } from "vitest";
import { api, signInWithApple } from "./fakes";

/// 中繼服務不再回報用量(purrdr.server#99、ADR-0021):用量回報端點已移除;
/// 會員快照的 `relayUsage` 與發憑證仍讀既有資料表(舊版 App 還在讀,留給 #101 清掉)。從 HTTP 入口驗證;時間用 vi.spyOn(Date, "now") 注入。

afterEach(() => {
  vi.restoreAllMocks();
});

const CODE_A = "a".repeat(64);
const CODE_B = "b".repeat(64);
const CODE_C = "c".repeat(64);

async function member(subject = "apple-user-1") {
  const signIn = await signInWithApple(subject);
  const id = signIn.body.member.id as string;
  await env.DB.prepare("UPDATE members SET relay_mode = 1 WHERE id = ?").bind(id).run();
  return { accessToken: signIn.body.accessToken as string, id };
}

function newKey(): string {
  return [...crypto.getRandomValues(new Uint8Array(32))].map((byte) => byte.toString(16).padStart(2, "0")).join("");
}

async function hashOf(key: string): Promise<string> {
  const bytes = new Uint8Array(key.match(/../g)!.map((pair) => parseInt(pair, 16)));
  const digest = await crypto.subtle.digest("SHA-256", bytes);
  return [...new Uint8Array(digest)].map((byte) => byte.toString(16).padStart(2, "0")).join("");
}

/// 開通的會員註冊一組中繼配對,回房間 id 與匿名 id。
async function pairing(me: { accessToken: string; id: string }, name: string | null = "我的 Mac") {
  const keyHash = await hashOf(newKey());
  const response = await api("POST", "/v1/members/me/relay-pairings", { accessToken: me.accessToken, body: name === null ? { keyHash } : { keyHash, name } });
  expect(response.status).toBe(201);
  const room = await env.DB.prepare("SELECT room_id FROM relay_pairings WHERE key_hash = ?").bind(keyHash).first<{ room_id: string }>();
  const anon = await env.DB.prepare("SELECT relay_anon_id FROM members WHERE id = ?").bind(me.id).first<{ relay_anon_id: string }>();
  return { keyHash, room: room!.room_id, sub: anon!.relay_anon_id };
}

/// 直接寫入連線中的 app 裝置紀錄(原本由用量回報寫入的資料)。
async function seedDevices(room: string, codes: string[], reportedAt = Date.now()) {
  for (const code of codes) {
    await env.DB.prepare("INSERT INTO relay_room_devices (room_id, device_code, reported_at) VALUES (?, ?, ?)").bind(room, code, reportedAt).run();
  }
}

async function snapshot(accessToken: string) {
  const response = await api("GET", "/v1/members/me", { accessToken });
  expect(response.status).toBe(200);
  return response.body.member.relayUsage as { limit: number; used: number; resetsAt: string; hosts: { name: string | null; devices: number; deviceLimit: number }[] };
}

describe("用量回報端點已移除", () => {
  it("POST /v1/relay/usage-report 回 404,不論有沒有帶密鑰", async () => {
    const response = await api("POST", "/v1/relay/usage-report", { body: { reportId: "r", room: "1".repeat(32), sub: "a".repeat(32), messages: 1, devices: [] } });

    expect(response.status).toBe(404);
    expect(response.body.error.code).toBe("not_found");
  });
});

describe("會員快照的 relayUsage", () => {
  it("hosts 列出每台沒撤銷的中繼配對:名稱、目前連線裝置數、上限 3;依建立順序", async () => {
    const me = await member();
    const first = await pairing(me, "書房 Mac");
    await new Promise((resolve) => setTimeout(resolve, 2));
    const second = await pairing(me, null);
    await seedDevices(first.room, [CODE_A, CODE_B]);
    await seedDevices(second.room, [CODE_C]);

    const usage = await snapshot(me.accessToken);

    expect(usage.hosts).toEqual([
      { name: "書房 Mac", devices: 2, deviceLimit: 3 },
      { name: null, devices: 1, deviceLimit: 3 },
    ]);
  });

  it("撤銷的配對與別人的配對不出現;沒有任何配對是空陣列", async () => {
    const me = await member("apple-me");
    const other = await member("apple-other");
    const revoked = await pairing(me, "舊主機");
    await pairing(other, "別人的主機");
    await api("DELETE", `/v1/members/me/relay-pairings/${revoked.keyHash}`, { accessToken: me.accessToken });

    expect((await snapshot(me.accessToken)).hosts).toEqual([]);
    expect((await snapshot(other.accessToken)).hosts).toEqual([{ name: "別人的主機", devices: 0, deviceLimit: 3 }]);
  });

  it("超過 3 分鐘沒更新的連線紀錄不算(已不再更新)", async () => {
    const me = await member();
    const { room } = await pairing(me);
    const now = Date.UTC(2026, 11, 6, 12, 0, 0);
    vi.spyOn(Date, "now").mockReturnValue(now);
    await seedDevices(room, [CODE_A, CODE_B], now);

    vi.spyOn(Date, "now").mockReturnValue(now + 3 * 60_000);
    expect((await snapshot(me.accessToken)).hosts[0]!.devices).toBe(2);
    vi.spyOn(Date, "now").mockReturnValue(now + 3 * 60_000 + 1);
    expect((await snapshot(me.accessToken)).hosts[0]!.devices).toBe(0);
  });

  it("沒開通的會員也回 relayUsage(含 hosts)", async () => {
    const signIn = await signInWithApple("apple-plain");

    const response = await api("GET", "/v1/members/me", { accessToken: signIn.body.accessToken });

    expect(response.body.member.relayUsage).toMatchObject({ used: 0, hosts: [] });
  });

  it("發憑證讀同一份資料:已滿 3 支裝置回 relay_device_limit;用量達上限不再擋發憑證(#98)", async () => {
    const me = await member();
    const key = newKey();
    await api("POST", "/v1/members/me/relay-pairings", { accessToken: me.accessToken, body: { keyHash: await hashOf(key) } });
    const row = await env.DB.prepare("SELECT room_id FROM relay_pairings").first<{ room_id: string }>();
    const now = Date.now();
    await env.DB.prepare("INSERT INTO devices (id, member_id, platform, created_at, last_seen_at) VALUES ('device-1', ?, 'ios', ?, ?)").bind(me.id, now, now).run();
    await env.DB.prepare("UPDATE members SET daily_relay_limit = 100 WHERE id = ?").bind(me.id).run();
    const keyHash = await hashOf(key);

    await seedDevices(row!.room_id, [CODE_A, CODE_B, CODE_C]);
    const full = await api("POST", "/v1/members/me/relay-tickets", { accessToken: me.accessToken, body: { keyHash, deviceId: "device-1" } });
    await env.DB.prepare("DELETE FROM relay_room_devices").run();
    await env.DB.prepare("INSERT INTO relay_daily_usage (member_id, day, used) VALUES (?, ?, 100)").bind(me.id, new Date(now).toISOString().slice(0, 10)).run();
    const exhausted = await api("POST", "/v1/members/me/relay-tickets", { accessToken: me.accessToken, body: { keyHash, deviceId: "device-1" } });

    expect(full.status).toBe(409);
    expect(full.body.error.code).toBe("relay_device_limit");
    expect(exhausted.status).toBe(200);
  });
});
