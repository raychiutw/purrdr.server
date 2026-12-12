import { env } from "cloudflare:workers";
import { decodeJwt, decodeProtectedHeader, importJWK, jwtVerify, SignJWT } from "jose";
import { afterEach, describe, expect, it, vi } from "vitest";
import { api, signInWithApple } from "./fakes";

/// 中繼配對與發憑證(purrdr.server#75、ADR-0019):app 與主機服務向後台領 2 分鐘的簽名憑證。
/// 全部從 HTTP 入口驗證;憑證用測試公鑰獨立驗證(模擬中繼服務);開通與用量直接寫 D1(比照 push-daily-limit.test.ts)。

afterEach(() => {
  vi.restoreAllMocks();
});

const DEVICE = "device-aaaa-1111";

async function member(subject = "apple-user-1") {
  const signIn = await signInWithApple(subject);
  const id = signIn.body.member.id as string;
  return { accessToken: signIn.body.accessToken as string, id };
}

async function enabledMember(subject = "apple-user-1") {
  const me = await member(subject);
  await env.DB.prepare("UPDATE members SET relay_mode = 1 WHERE id = ?").bind(me.id).run();
  return me;
}

function newKey(): string {
  return [...crypto.getRandomValues(new Uint8Array(32))].map((byte) => byte.toString(16).padStart(2, "0")).join("");
}

/// 雜湊 = 密鑰 32 bytes 的 SHA-256(小寫 hex)。用 WebCrypto 另外算，不經後台程式。
async function hashOf(key: string): Promise<string> {
  const bytes = new Uint8Array(key.match(/../g)!.map((pair) => parseInt(pair, 16)));
  const digest = await crypto.subtle.digest("SHA-256", bytes);
  return [...new Uint8Array(digest)].map((byte) => byte.toString(16).padStart(2, "0")).join("");
}

async function register(accessToken: string, key: string, extra: Record<string, unknown> = {}) {
  return api("POST", "/v1/members/me/relay-pairings", { accessToken, body: { keyHash: await hashOf(key), ...extra } });
}

/// 開通的會員註冊一組中繼配對,回金鑰與雜湊。
async function pairing(me: { accessToken: string }, extra: Record<string, unknown> = {}) {
  const key = newKey();
  const response = await register(me.accessToken, key, extra);
  expect(response.status).toBe(201);
  return { key, keyHash: await hashOf(key) };
}

async function insertDevice(memberId: string, deviceId = DEVICE, revokedAt: number | null = null) {
  const now = Date.now();
  await env.DB.prepare("INSERT INTO devices (id, member_id, platform, created_at, last_seen_at, revoked_at) VALUES (?, ?, 'ios', ?, ?, ?)")
    .bind(deviceId, memberId, now, now, revokedAt)
    .run();
}

function hostTicket(key: string, headers: Record<string, string> = {}) {
  return api("POST", "/v1/relay/host-ticket", { body: { key }, headers });
}

/// deviceId 預設是 DEVICE;傳 null 表示 body 不帶這個欄位。
function appTicket(accessToken: string, keyHash: string, deviceId: string | null = DEVICE) {
  return api("POST", "/v1/members/me/relay-tickets", { accessToken, body: deviceId === null ? { keyHash } : { keyHash, deviceId } });
}

/// 模擬中繼服務:只用公鑰驗簽名、發行者、對象與到期。
async function verify(ticket: string, now = Date.now()) {
  const publicKey = await importJWK(JSON.parse(env.TEST_RELAY_TICKET_PUBLIC_JWK), "ES256");
  return jwtVerify(ticket, publicKey, { issuer: "purrdr-backend", audience: "purrdr-relay", algorithms: ["ES256"], currentDate: new Date(now) });
}

async function roomOf(keyHash: string): Promise<string> {
  const row = await env.DB.prepare("SELECT room_id FROM relay_pairings WHERE key_hash = ?").bind(keyHash).first<{ room_id: string }>();
  return row!.room_id;
}

async function anonIdOf(memberId: string): Promise<string> {
  const row = await env.DB.prepare("SELECT relay_anon_id FROM members WHERE id = ?").bind(memberId).first<{ relay_anon_id: string }>();
  return row!.relay_anon_id;
}

describe("中繼配對的建立與撤銷", () => {
  it("開通的會員註冊配對:只存雜湊與隨機房間 id,不存金鑰", async () => {
    const me = await enabledMember();
    const key = newKey();

    const response = await register(me.accessToken, key, { name: "我的 Mac" });

    expect(response.status).toBe(201);
    expect(response.body).toEqual({ registered: true });
    const row = await env.DB.prepare("SELECT member_id, key_hash, room_id, host_name, revoked_at FROM relay_pairings").first<Record<string, unknown>>();
    expect(row).toMatchObject({ member_id: me.id, key_hash: await hashOf(key), host_name: "我的 Mac", revoked_at: null });
    expect(row!.room_id).toMatch(/^[0-9a-f]{32}$/);
    expect(JSON.stringify(row)).not.toContain(key);
  });

  it("未開通的會員不能註冊配對(relay_not_enabled)", async () => {
    const me = await member();

    const response = await register(me.accessToken, newKey());

    expect(response.status).toBe(403);
    expect(response.body.error.code).toBe("relay_not_enabled");
  });

  it("keyHash 不是 64 位小寫 hex 回 400;沒有存取權杖回 401", async () => {
    const me = await enabledMember();

    const bad = await api("POST", "/v1/members/me/relay-pairings", { accessToken: me.accessToken, body: { keyHash: "xyz" } });
    const anonymous = await api("POST", "/v1/members/me/relay-pairings", { body: { keyHash: await hashOf(newKey()) } });

    expect(bad.status).toBe(400);
    expect(anonymous.status).toBe(401);
  });

  it("別的會員已用的金鑰回 409 relay_pairing_in_use", async () => {
    const owner = await enabledMember("apple-owner");
    const other = await enabledMember("apple-other");
    const key = newKey();
    await register(owner.accessToken, key);

    const response = await register(other.accessToken, key);

    expect(response.status).toBe(409);
    expect(response.body.error.code).toBe("relay_pairing_in_use");
  });

  it("同一會員重複註冊:房間 id 不變,名稱更新", async () => {
    const me = await enabledMember();
    const key = newKey();
    await register(me.accessToken, key, { name: "舊名稱" });
    const before = await roomOf(await hashOf(key));

    const again = await register(me.accessToken, key, { name: "新名稱" });

    expect(again.status).toBe(201);
    expect(await roomOf(await hashOf(key))).toBe(before);
    const row = await env.DB.prepare("SELECT host_name FROM relay_pairings").first<{ host_name: string }>();
    expect(row!.host_name).toBe("新名稱");
  });

  it("撤銷:204 且冪等;撤銷後主機與 app 都領不到憑證(relay_pairing_invalid)", async () => {
    const me = await enabledMember();
    await insertDevice(me.id);
    const { key, keyHash } = await pairing(me);

    const first = await api("DELETE", `/v1/members/me/relay-pairings/${keyHash}`, { accessToken: me.accessToken });
    const second = await api("DELETE", `/v1/members/me/relay-pairings/${keyHash}`, { accessToken: me.accessToken });
    const host = await hostTicket(key);
    const app = await appTicket(me.accessToken, keyHash);

    expect(first.status).toBe(204);
    expect(second.status).toBe(204);
    expect(host.status).toBe(401);
    expect(host.body.error.code).toBe("relay_pairing_invalid");
    expect(app.status).toBe(404);
    expect(app.body.error.code).toBe("relay_pairing_invalid");
  });

  it("別的會員撤銷不了我的配對(也回 204,但配對仍可用)", async () => {
    const me = await enabledMember("apple-me");
    const stranger = await enabledMember("apple-stranger");
    const { key, keyHash } = await pairing(me);

    const response = await api("DELETE", `/v1/members/me/relay-pairings/${keyHash}`, { accessToken: stranger.accessToken });

    expect(response.status).toBe(204);
    expect((await hostTicket(key)).status).toBe(200);
  });

  it("撤銷過的金鑰不能再註冊回來(relay_pairing_revoked),要換新金鑰", async () => {
    const me = await enabledMember();
    const { key, keyHash } = await pairing(me);
    await api("DELETE", `/v1/members/me/relay-pairings/${keyHash}`, { accessToken: me.accessToken });

    const response = await register(me.accessToken, key);

    expect(response.status).toBe(409);
    expect(response.body.error.code).toBe("relay_pairing_revoked");
  });
});

describe("主機服務領憑證", () => {
  it("成功:憑證可用公鑰驗證,只含匿名 id、房間 id、角色與到期(2 分鐘),不含會員 id 或 email", async () => {
    const me = await enabledMember();
    const { key, keyHash } = await pairing(me);
    const now = Date.UTC(2026, 11, 6, 13, 0, 0);
    vi.spyOn(Date, "now").mockReturnValue(now);

    const response = await hostTicket(key);

    expect(response.status).toBe(200);
    const { payload, protectedHeader } = await verify(response.body.ticket, now);
    expect(protectedHeader.alg).toBe("ES256");
    expect(payload).toMatchObject({ role: "host", sub: await anonIdOf(me.id), room: await roomOf(keyHash), iss: "purrdr-backend", aud: "purrdr-relay" });
    expect(payload.exp! - payload.iat!).toBe(120);
    expect(payload.iat).toBe(now / 1000);
    expect(payload.dev).toBeUndefined();
    expect(response.body.expiresAt).toBe(new Date(now + 120_000).toISOString());
    const text = JSON.stringify(payload);
    expect(text).not.toContain(me.id);
    expect(text).not.toContain("@");
  });

  it("不認得的金鑰回 401 relay_pairing_invalid;格式不對回 400", async () => {
    const unknown = await hostTicket(newKey());
    const malformed = await hostTicket("not-a-key");

    expect(unknown.status).toBe(401);
    expect(unknown.body.error.code).toBe("relay_pairing_invalid");
    expect(malformed.status).toBe(400);
  });

  it("會員被關閉開通後回 403 relay_not_enabled", async () => {
    const me = await enabledMember();
    const { key } = await pairing(me);
    await env.DB.prepare("UPDATE members SET relay_mode = 0 WHERE id = ?").bind(me.id).run();

    const response = await hostTicket(key);

    expect(response.status).toBe(403);
    expect(response.body.error.code).toBe("relay_not_enabled");
  });

  it("今日用量達上限回 429 relay_quota_exhausted 並帶 Retry-After;差一則仍放行", async () => {
    const me = await enabledMember();
    const { key } = await pairing(me);
    await env.DB.prepare("UPDATE members SET daily_relay_limit = 50 WHERE id = ?").bind(me.id).run();
    const now = Date.UTC(2026, 11, 6, 23, 0, 0);
    vi.spyOn(Date, "now").mockReturnValue(now);
    await env.DB.prepare("INSERT INTO relay_daily_usage (member_id, day, used) VALUES (?, '2026-12-06', 49)").bind(me.id).run();

    expect((await hostTicket(key)).status).toBe(200);

    await env.DB.prepare("UPDATE relay_daily_usage SET used = 50").run();
    const exhausted = await hostTicket(key);

    expect(exhausted.status).toBe(429);
    expect(exhausted.body.error.code).toBe("relay_quota_exhausted");
    expect(exhausted.headers.get("retry-after")).toBe("3600");
  });

  it("每日上限為 0 立刻停用;昨天的用量不算今天", async () => {
    const me = await enabledMember();
    const { key } = await pairing(me);
    const now = Date.UTC(2026, 11, 6, 1, 0, 0);
    vi.spyOn(Date, "now").mockReturnValue(now);
    await env.DB.prepare("INSERT INTO relay_daily_usage (member_id, day, used) VALUES (?, '2026-12-05', 999999)").bind(me.id).run();

    expect((await hostTicket(key)).status).toBe(200);

    await env.DB.prepare("UPDATE members SET daily_relay_limit = 0 WHERE id = ?").bind(me.id).run();
    const stopped = await hostTicket(key);

    expect(stopped.status).toBe(429);
    expect(stopped.body.error.code).toBe("relay_quota_exhausted");
  });

  it("沒設簽章金鑰時回 503 relay_unavailable(不是 500)", async () => {
    const me = await enabledMember();
    const { key } = await pairing(me);
    const original = env.RELAY_TICKET_PRIVATE_KEY;
    env.RELAY_TICKET_PRIVATE_KEY = undefined;

    try {
      const response = await hostTicket(key);

      expect(response.status).toBe(503);
      expect(response.body.error.code).toBe("relay_unavailable");
    } finally {
      env.RELAY_TICKET_PRIVATE_KEY = original;
    }
  });
});

describe("app 領憑證", () => {
  it("成功:角色 app,帶裝置代號;同裝置同房間代號固定,換房間或換裝置就不同,代號不含裝置 id", async () => {
    const me = await enabledMember();
    await insertDevice(me.id, DEVICE);
    await insertDevice(me.id, "device-bbbb-2222");
    const first = await pairing(me);
    const second = await pairing(me);
    const now = Date.UTC(2026, 11, 6, 13, 0, 0);
    vi.spyOn(Date, "now").mockReturnValue(now);

    const a1 = await appTicket(me.accessToken, first.keyHash, DEVICE);
    const a2 = await appTicket(me.accessToken, first.keyHash, DEVICE);
    const otherRoom = await appTicket(me.accessToken, second.keyHash, DEVICE);
    const otherDevice = await appTicket(me.accessToken, first.keyHash, "device-bbbb-2222");

    expect(a1.status).toBe(200);
    const claims = (await verify(a1.body.ticket, now)).payload;
    expect(claims).toMatchObject({ role: "app", sub: await anonIdOf(me.id), room: await roomOf(first.keyHash) });
    expect(claims.dev).toMatch(/^[0-9a-f]{64}$/);
    expect(claims.exp! - claims.iat!).toBe(120);
    expect(decodeJwt(a2.body.ticket).dev).toBe(claims.dev);
    expect(decodeJwt(otherRoom.body.ticket).dev).not.toBe(claims.dev);
    expect(decodeJwt(otherDevice.body.ticket).dev).not.toBe(claims.dev);
    expect(JSON.stringify(claims)).not.toContain(DEVICE);
    expect(JSON.stringify(claims)).not.toContain(me.id);
  });

  it("別人的或不存在的配對回 404 relay_pairing_invalid", async () => {
    const owner = await enabledMember("apple-owner");
    const stranger = await enabledMember("apple-stranger");
    await insertDevice(stranger.id);
    const { keyHash } = await pairing(owner);

    const notMine = await appTicket(stranger.accessToken, keyHash);
    const unknown = await appTicket(stranger.accessToken, await hashOf(newKey()));

    expect(notMine.status).toBe(404);
    expect(notMine.body.error.code).toBe("relay_pairing_invalid");
    expect(unknown.status).toBe(404);
  });

  it("deviceId 沒帶或格式不對回 400;不是自己的、已撤銷的或不存在的裝置回 404 device_not_found", async () => {
    const me = await enabledMember("apple-me");
    const stranger = await member("apple-stranger");
    await insertDevice(stranger.id, "device-stranger");
    await insertDevice(me.id, "device-revoked", Date.now());
    const { keyHash } = await pairing(me);

    expect((await appTicket(me.accessToken, keyHash, null)).status).toBe(400);
    expect((await appTicket(me.accessToken, keyHash, "bad id with spaces")).status).toBe(400);
    for (const deviceId of ["device-stranger", "device-revoked", "device-missing"]) {
      const response = await appTicket(me.accessToken, keyHash, deviceId);
      expect(response.status).toBe(404);
      expect(response.body.error.code).toBe("device_not_found");
    }
  });

  it("沒有存取權杖回 401", async () => {
    const response = await api("POST", "/v1/members/me/relay-tickets", { body: { keyHash: await hashOf(newKey()), deviceId: DEVICE } });

    expect(response.status).toBe(401);
  });

  it("未開通回 403 relay_not_enabled;額度用完回 429 relay_quota_exhausted", async () => {
    const me = await enabledMember();
    await insertDevice(me.id);
    const { keyHash } = await pairing(me);

    await env.DB.prepare("UPDATE members SET daily_relay_limit = 0 WHERE id = ?").bind(me.id).run();
    const exhausted = await appTicket(me.accessToken, keyHash);
    await env.DB.prepare("UPDATE members SET relay_mode = 0 WHERE id = ?").bind(me.id).run();
    const disabled = await appTicket(me.accessToken, keyHash);

    expect(exhausted.status).toBe(429);
    expect(exhausted.body.error.code).toBe("relay_quota_exhausted");
    expect(disabled.status).toBe(403);
    expect(disabled.body.error.code).toBe("relay_not_enabled");
  });
});

describe("裝置數上限(每台主機最多 3 支)", () => {
  async function setup() {
    const me = await enabledMember();
    await insertDevice(me.id, DEVICE);
    const { keyHash } = await pairing(me);
    return { me, keyHash, room: await roomOf(keyHash) };
  }

  async function report(room: string, codes: string[], reportedAt = Date.now()) {
    for (const code of codes) {
      await env.DB.prepare("INSERT INTO relay_room_devices (room_id, device_code, reported_at) VALUES (?, ?, ?)").bind(room, code, reportedAt).run();
    }
  }

  async function ownCode(me: { accessToken: string }, keyHash: string): Promise<string> {
    return decodeJwt((await appTicket(me.accessToken, keyHash)).body.ticket).dev as string;
  }

  it("已有 3 支其他裝置在連線:回 409 relay_device_limit", async () => {
    const { me, keyHash, room } = await setup();
    await report(room, ["c1", "c2", "c3"]);

    const response = await appTicket(me.accessToken, keyHash);

    expect(response.status).toBe(409);
    expect(response.body.error.code).toBe("relay_device_limit");
  });

  it("只有 2 支其他裝置在連線:放行", async () => {
    const { me, keyHash, room } = await setup();
    await report(room, ["c1", "c2"]);

    expect((await appTicket(me.accessToken, keyHash)).status).toBe(200);
  });

  it("3 支裡有自己(重連取代自己上一條):放行,不佔新名額", async () => {
    const { me, keyHash, room } = await setup();
    const mine = await ownCode(me, keyHash);
    await report(room, [mine, "c2", "c3"]);

    expect((await appTicket(me.accessToken, keyHash)).status).toBe(200);
  });

  it("中繼服務停止回報太久(超過 3 分鐘)的紀錄不算", async () => {
    const { me, keyHash, room } = await setup();
    const now = Date.UTC(2026, 11, 6, 13, 0, 0);
    vi.spyOn(Date, "now").mockReturnValue(now);
    await report(room, ["c1", "c2", "c3"], now - 3 * 60_000 - 1);

    expect((await appTicket(me.accessToken, keyHash)).status).toBe(200);
  });

  it("別的房間的裝置不算", async () => {
    const { me, keyHash } = await setup();
    const other = await pairing(me);
    await report(await roomOf(other.keyHash), ["c1", "c2", "c3"]);

    expect((await appTicket(me.accessToken, keyHash)).status).toBe(200);
  });

  it("主機服務領憑證不受裝置數上限影響", async () => {
    const { me, room } = await setup();
    const key = newKey();
    await register(me.accessToken, key);
    await report(await roomOf(await hashOf(key)), ["c1", "c2", "c3"]);
    void room;

    expect((await hostTicket(key)).status).toBe(200);
  });
});

describe("憑證驗證(中繼服務視角)", () => {
  async function issued() {
    const me = await enabledMember();
    const { key } = await pairing(me);
    const now = Date.UTC(2026, 11, 6, 13, 0, 0);
    vi.spyOn(Date, "now").mockReturnValue(now);
    return { ticket: (await hostTicket(key)).body.ticket as string, now };
  }

  it("2 分鐘內有效,過了就被拒", async () => {
    const { ticket, now } = await issued();

    await expect(verify(ticket, now + 119_000)).resolves.toBeDefined();
    await expect(verify(ticket, now + 121_000)).rejects.toThrow(/exp/);
  });

  it("竄改內容(換房間)簽名就不符", async () => {
    const { ticket, now } = await issued();
    const [header, payload, signature] = ticket.split(".");
    const claims = JSON.parse(atob(payload!.replace(/-/g, "+").replace(/_/g, "/")));
    claims.room = "0".repeat(32);
    const forged = `${header}.${btoa(JSON.stringify(claims)).replace(/=+$/, "").replace(/\+/g, "-").replace(/\//g, "_")}.${signature}`;

    await expect(verify(forged, now)).rejects.toThrow(/signature/);
  });

  it("別把金鑰簽的憑證不被接受", async () => {
    const { now } = await issued();
    const pair = (await crypto.subtle.generateKey({ name: "ECDSA", namedCurve: "P-256" }, true, ["sign", "verify"])) as CryptoKeyPair;
    const foreign = await new SignJWT({ role: "host", room: "x" })
      .setProtectedHeader({ alg: "ES256" })
      .setIssuer("purrdr-backend")
      .setAudience("purrdr-relay")
      .setIssuedAt(now / 1000)
      .setExpirationTime(now / 1000 + 120)
      .sign(pair.privateKey);

    await expect(verify(foreign, now)).rejects.toThrow(/signature/);
  });
});

describe("相關行為", () => {
  it("會員快照的 relayUsage.used 讀今日用量", async () => {
    const me = await enabledMember();
    vi.spyOn(Date, "now").mockReturnValue(Date.UTC(2026, 11, 6, 13, 0, 0));
    await env.DB.prepare("INSERT INTO relay_daily_usage (member_id, day, used) VALUES (?, '2026-12-06', 1234)").bind(me.id).run();
    await env.DB.prepare("INSERT INTO relay_daily_usage (member_id, day, used) VALUES (?, '2026-12-05', 9999)").bind(me.id).run();

    const response = await api("GET", "/v1/members/me", { accessToken: me.accessToken });

    expect(response.body.member.relayUsage.used).toBe(1234);
  });

  it("發憑證套用現有的 IP 限流", { timeout: 20000 }, async () => {
    const [a, b, c] = crypto.getRandomValues(new Uint8Array(3));
    const ip = `10.${a}.${b}.${c}`;
    const statuses: number[] = [];

    for (let i = 0; i < 121; i += 1) {
      statuses.push((await hostTicket(newKey(), { "cf-connecting-ip": ip })).status);
    }

    expect(statuses.slice(0, 60).every((status) => status === 401)).toBe(true);
    expect(statuses).toContain(429);
  });
});

describe("公鑰清單(JWKS)與憑證的 kid(purrdr.server#96)", () => {
  type PublicJwk = { kty: string; crv: string; x: string; y: string; kid: string; alg: string; use: string; d?: string };

  async function jwks() {
    return api("GET", "/v1/relay/jwks");
  }

  it("不用登入就能取得清單,同時列出目前與前一把金鑰,且不含私鑰", async () => {
    const response = await jwks();

    expect(response.status).toBe(200);
    const keys = response.body.keys as PublicJwk[];
    expect(keys).toHaveLength(2);
    expect(new Set(keys.map((key) => key.kid)).size).toBe(2);
    for (const key of keys) {
      expect(key).toMatchObject({ kty: "EC", crv: "P-256", alg: "ES256", use: "sig" });
      expect(key.d).toBeUndefined();
    }
    expect(response.headers.get("cache-control")).toContain("max-age");
  });

  it("發出的憑證帶 kid,且能用清單中對應 kid 的公鑰驗證", async () => {
    const me = await enabledMember();
    const { key } = await pairing(me);

    const issued = await hostTicket(key);
    const header = decodeProtectedHeader(issued.body.ticket);
    const keys = (await jwks()).body.keys as PublicJwk[];
    const matching = keys.find((candidate) => candidate.kid === header.kid);

    expect(header.alg).toBe("ES256");
    expect(matching).toBeDefined();
    const publicKey = await importJWK(matching!, "ES256");
    await jwtVerify(issued.body.ticket, publicKey, { issuer: "purrdr-backend", audience: "purrdr-relay", algorithms: ["ES256"] });
  });

  it("沒設簽章金鑰時清單回 503 relay_unavailable", async () => {
    const original = env.RELAY_TICKET_PRIVATE_KEY;
    env.RELAY_TICKET_PRIVATE_KEY = undefined;
    try {
      const response = await jwks();

      expect(response.status).toBe(503);
      expect(response.body.error.code).toBe("relay_unavailable");
    } finally {
      env.RELAY_TICKET_PRIVATE_KEY = original;
    }
  });
});
