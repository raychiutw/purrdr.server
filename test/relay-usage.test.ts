import { env } from "cloudflare:workers";
import { afterEach, describe, expect, it, vi } from "vitest";
import { api, signInWithApple } from "./fakes";

/// 中繼用量回報與查詢(purrdr.server#76、ADR-0019):中繼服務每分鐘回報每個房間的入站訊息數與連線中的 app 裝置代號,
/// 後台存下來,會員快照的 `relayUsage` 帶真實的今日訊息數與每台主機的連線裝置數,發憑證(#75)讀同一份資料。
/// 全部從 HTTP 入口驗證;時間用 vi.spyOn(Date, "now") 注入。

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

type Report = { reportId?: string; room?: string; sub?: string; messages?: unknown; devices?: unknown };

function report(body: Report, secret: string | null | undefined = env.RELAY_REPORT_SECRET, headers: Record<string, string> = {}) {
  return api("POST", "/v1/relay/usage-report", {
    body,
    headers: secret === null || secret === undefined ? headers : { authorization: `Bearer ${secret}`, ...headers },
  });
}

async function snapshot(accessToken: string) {
  const response = await api("GET", "/v1/members/me", { accessToken });
  expect(response.status).toBe(200);
  return response.body.member.relayUsage as { limit: number; used: number; resetsAt: string; hosts: { name: string | null; devices: number; deviceLimit: number }[] };
}

async function deviceCodes(room: string): Promise<string[]> {
  const { results } = await env.DB.prepare("SELECT device_code FROM relay_room_devices WHERE room_id = ? ORDER BY device_code").bind(room).all<{ device_code: string }>();
  return results.map((row) => row.device_code);
}

describe("回報回應的剩餘額度(給中繼服務在連線中途判斷額度用完)", () => {
  it("remaining = 會員今日上限 − 已用;跨主機合計,用完是 0 不為負", async () => {
    const me = await member();
    const first = await pairing(me, "A");
    const second = await pairing(me, "B");
    await env.DB.prepare("UPDATE members SET daily_relay_limit = 100 WHERE id = ?").bind(me.id).run();

    const a = await report({ reportId: "a", room: first.room, sub: first.sub, messages: 60, devices: [] });
    const b = await report({ reportId: "b", room: second.room, sub: second.sub, messages: 30, devices: [] });
    const over = await report({ reportId: "c", room: second.room, sub: second.sub, messages: 30, devices: [] });

    expect([a.body.remaining, b.body.remaining, over.body.remaining]).toEqual([40, 10, 0]);
  });

  it("上限設成 0(緊急停用)時 remaining 是 0", async () => {
    const me = await member();
    const { room, sub } = await pairing(me);
    await env.DB.prepare("UPDATE members SET daily_relay_limit = 0 WHERE id = ?").bind(me.id).run();

    expect((await report({ reportId: "z", room, sub, messages: 0, devices: [] })).body.remaining).toBe(0);
  });
});

describe("回報入口", () => {
  it("接受回報:今日訊息數累加,會員快照看得到", async () => {
    const me = await member();
    const { room, sub } = await pairing(me);

    const first = await report({ reportId: "r1", room, sub, messages: 120, devices: [] });
    const second = await report({ reportId: "r2", room, sub, messages: 30, devices: [] });

    expect(first.status).toBe(200);
    expect(first.body).toEqual({ accepted: true, duplicate: false, remaining: 99_880 });
    expect(second.status).toBe(200);
    expect(second.body.remaining).toBe(99_850);
    expect((await snapshot(me.accessToken)).used).toBe(150);
  });

  it("同一個回報 id 重送不重複累加(回 duplicate: true)", async () => {
    const me = await member();
    const { room, sub } = await pairing(me);

    await report({ reportId: "same", room, sub, messages: 100, devices: [] });
    const retry = await report({ reportId: "same", room, sub, messages: 100, devices: [] });

    expect(retry.status).toBe(200);
    expect(retry.body).toEqual({ accepted: true, duplicate: true, remaining: 99_900 });
    expect((await snapshot(me.accessToken)).used).toBe(100);
  });

  it("同時送來的重複回報只算一次", async () => {
    const me = await member();
    const { room, sub } = await pairing(me);

    const results = await Promise.all([1, 2, 3].map(() => report({ reportId: "race", room, sub, messages: 10, devices: [] })));

    expect(results.every((result) => result.status === 200)).toBe(true);
    expect(results.filter((result) => result.body.duplicate === false)).toHaveLength(1);
    expect((await snapshot(me.accessToken)).used).toBe(10);
  });

  it("預先檢查沒看到(同時到的重複回報)時,撞到主鍵也回 duplicate,且不重複累加", async () => {
    const me = await member();
    const { room, sub } = await pairing(me);
    await report({ reportId: "race-window", room, sub, messages: 10, devices: [CODE_A] });
    // 模擬兩個同時到的請求:第二個在預先檢查時,第一個還沒寫入(查不到已存在的回報 id)。
    const prepare = env.DB.prepare.bind(env.DB);
    vi.spyOn(env.DB, "prepare").mockImplementation((sql: string) =>
      prepare(sql.includes("FROM relay_reports WHERE id") ? "SELECT 1 AS found WHERE 0 AND ? IS NOT NULL" : sql),
    );

    const second = await report({ reportId: "race-window", room, sub, messages: 10, devices: [CODE_B] });

    expect(second.status).toBe(200);
    expect(second.body).toEqual({ accepted: true, duplicate: true, remaining: 99_990 });
    expect((await snapshot(me.accessToken)).used).toBe(10);
    expect(await deviceCodes(room)).toEqual([CODE_A]);
  });

  it("同一份回報裡重複的裝置代號只算一次", async () => {
    const me = await member();
    const { room, sub } = await pairing(me);

    const response = await report({ reportId: "dup-codes", room, sub, messages: 1, devices: [CODE_A, CODE_A, CODE_B] });

    expect(response.status).toBe(200);
    expect(await deviceCodes(room)).toEqual([CODE_A, CODE_B]);
  });

  it("連線裝置代號整組取代;空陣列清掉", async () => {
    const me = await member();
    const { room, sub } = await pairing(me);

    await report({ reportId: "d1", room, sub, messages: 0, devices: [CODE_A, CODE_B] });
    expect(await deviceCodes(room)).toEqual([CODE_A, CODE_B]);

    await report({ reportId: "d2", room, sub, messages: 0, devices: [CODE_C] });
    expect(await deviceCodes(room)).toEqual([CODE_C]);

    await report({ reportId: "d3", room, sub, messages: 0, devices: [] });
    expect(await deviceCodes(room)).toEqual([]);
  });

  it("每日 UTC 0:00 清零:跨午夜的訊息數歸到新的一天", async () => {
    const me = await member();
    const { room, sub } = await pairing(me);

    vi.spyOn(Date, "now").mockReturnValue(Date.UTC(2026, 11, 6, 23, 59, 0));
    await report({ reportId: "day1", room, sub, messages: 500, devices: [] });
    expect((await snapshot(me.accessToken)).used).toBe(500);

    vi.spyOn(Date, "now").mockReturnValue(Date.UTC(2026, 11, 7, 0, 0, 0));
    expect((await snapshot(me.accessToken)).used).toBe(0);
    await report({ reportId: "day2", room, sub, messages: 7, devices: [] });
    expect((await snapshot(me.accessToken)).used).toBe(7);
  });

  it("超過 48 小時的回報 id 紀錄在新回報進來時清掉", async () => {
    const me = await member();
    const { room, sub } = await pairing(me);
    const now = Date.UTC(2026, 11, 6, 12, 0, 0);
    vi.spyOn(Date, "now").mockReturnValue(now);
    await env.DB.prepare("INSERT INTO relay_reports (id, received_at) VALUES ('old', ?), ('recent', ?)").bind(now - 48 * 3_600_000 - 1, now - 47 * 3_600_000).run();

    await report({ reportId: "new", room, sub, messages: 1, devices: [] });

    const { results } = await env.DB.prepare("SELECT id FROM relay_reports ORDER BY id").all<{ id: string }>();
    expect(results.map((row) => row.id)).toEqual(["new", "recent"]);
  });

  it("沒開通的會員(例如剛被關閉)的房間仍接受回報:已經發生的訊息要記下來", async () => {
    const me = await member();
    const { room, sub } = await pairing(me);
    await env.DB.prepare("UPDATE members SET relay_mode = 0 WHERE id = ?").bind(me.id).run();

    expect((await report({ reportId: "late", room, sub, messages: 5, devices: [] })).status).toBe(200);
    expect((await snapshot(me.accessToken)).used).toBe(5);
  });
});

describe("回報入口的驗證與格式", () => {
  it("只接受帶共享密鑰的中繼服務:沒帶、帶錯都回 401", async () => {
    const me = await member();
    const { room, sub } = await pairing(me);
    const body = { reportId: "x", room, sub, messages: 1, devices: [] };

    const missing = await report(body, null);
    const wrong = await report(body, "wrong-secret");
    const shorter = await report(body, env.RELAY_REPORT_SECRET!.slice(0, -1));
    const bearerOnly = await report(body, null, { authorization: "Bearer " });

    for (const response of [missing, wrong, shorter, bearerOnly]) {
      expect(response.status).toBe(401);
      expect(response.body.error.code).toBe("invalid_relay_secret");
    }
    expect((await snapshot(me.accessToken)).used).toBe(0);
  });

  it("會員存取權杖不能當回報密鑰", async () => {
    const me = await member();
    const { room, sub } = await pairing(me);

    const response = await report({ reportId: "x", room, sub, messages: 1, devices: [] }, me.accessToken);

    expect(response.status).toBe(401);
  });

  it("沒設共享密鑰時回 503 relay_unavailable", async () => {
    const original = env.RELAY_REPORT_SECRET;
    env.RELAY_REPORT_SECRET = undefined;

    try {
      const response = await report({ reportId: "x", room: "0".repeat(32), sub: "0".repeat(32), messages: 1, devices: [] }, "anything");

      expect(response.status).toBe(503);
      expect(response.body.error.code).toBe("relay_unavailable");
    } finally {
      env.RELAY_REPORT_SECRET = original;
    }
  });

  it("欄位不合法回 400:沒有的、格式不對的、負數或非整數的訊息數、壞的裝置代號", async () => {
    const me = await member();
    const { room, sub } = await pairing(me);
    const good = { reportId: "ok", room, sub, messages: 1, devices: [CODE_A] };
    const bad: Report[] = [
      { ...good, reportId: undefined },
      { ...good, reportId: "" },
      { ...good, reportId: "x".repeat(129) },
      { ...good, room: "nothex" },
      { ...good, sub: "nothex" },
      { ...good, messages: undefined },
      { ...good, messages: -1 },
      { ...good, messages: 1.5 },
      { ...good, messages: "10" },
      { ...good, messages: 1_000_000_001 },
      { ...good, devices: undefined },
      { ...good, devices: "nope" },
      { ...good, devices: ["short"] },
      { ...good, devices: Array.from({ length: 17 }, (_, index) => index.toString(16).padStart(64, "0")) },
    ];

    for (const body of bad) {
      const response = await report(body);
      expect(response.status, JSON.stringify(body)).toBe(400);
    }
    expect((await snapshot(me.accessToken)).used).toBe(0);
    expect((await report(good)).status).toBe(200);
  });

  it("不認得的房間回 404 relay_room_unknown;匿名 id 對不上那個房間的會員回 400", async () => {
    const me = await member("apple-me");
    const other = await member("apple-other");
    const mine = await pairing(me);
    const theirs = await pairing(other);

    const unknown = await report({ reportId: "u", room: "f".repeat(32), sub: mine.sub, messages: 1, devices: [] });
    const mismatch = await report({ reportId: "m", room: mine.room, sub: theirs.sub, messages: 1, devices: [] });

    expect(unknown.status).toBe(404);
    expect(unknown.body.error.code).toBe("relay_room_unknown");
    expect(mismatch.status).toBe(400);
    expect((await snapshot(me.accessToken)).used).toBe(0);
    expect((await snapshot(other.accessToken)).used).toBe(0);
  });

  it("驗證失敗不留下回報 id(之後修正過同一個 id 還能送)", async () => {
    const me = await member();
    const { room, sub } = await pairing(me);

    await report({ reportId: "retryable", room, sub, messages: -5, devices: [] });
    const fixed = await report({ reportId: "retryable", room, sub, messages: 5, devices: [] });

    expect(fixed.body.duplicate).toBe(false);
    expect((await snapshot(me.accessToken)).used).toBe(5);
  });

  it("不受 IP 限流(中繼服務的回報量大,而且有密鑰把關)", { timeout: 20000 }, async () => {
    const me = await member();
    const { room, sub } = await pairing(me);
    const [a, b, c] = crypto.getRandomValues(new Uint8Array(3));
    const ip = `10.${a}.${b}.${c}`;

    const statuses: number[] = [];
    for (let i = 0; i < 70; i += 1) {
      statuses.push((await report({ reportId: `burst-${i}`, room, sub, messages: 1, devices: [] }, env.RELAY_REPORT_SECRET, { "cf-connecting-ip": ip })).status);
    }

    expect(statuses.every((status) => status === 200)).toBe(true);
  });

  it("日誌不出現匿名 id 或房間 id", async () => {
    const me = await member();
    const { room, sub } = await pairing(me);
    const spies = (["log", "info", "warn", "error", "debug"] as const).map((level) => vi.spyOn(console, level).mockImplementation(() => {}));

    await report({ reportId: "log1", room, sub, messages: 1, devices: [CODE_A] });
    await report({ reportId: "log1", room, sub, messages: 1, devices: [CODE_A] });
    await report({ reportId: "log2", room: "f".repeat(32), sub, messages: 1, devices: [] });
    await report({ reportId: "log3", room, sub, messages: -1, devices: [] });

    const logged = JSON.stringify(spies.flatMap((spy) => spy.mock.calls));
    expect(logged).not.toContain(sub);
    expect(logged).not.toContain(room);
    expect(logged).not.toContain(CODE_A);
  });
});

describe("會員快照的 relayUsage", () => {
  it("hosts 列出每台沒撤銷的中繼配對:名稱、目前連線裝置數、上限 3;依建立順序", async () => {
    const me = await member();
    const first = await pairing(me, "書房 Mac");
    await new Promise((resolve) => setTimeout(resolve, 2));
    const second = await pairing(me, null);
    await report({ reportId: "h1", room: first.room, sub: first.sub, messages: 0, devices: [CODE_A, CODE_B] });
    await report({ reportId: "h2", room: second.room, sub: second.sub, messages: 0, devices: [CODE_C] });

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

  it("超過 3 分鐘沒更新的連線紀錄不算(中繼服務停止回報)", async () => {
    const me = await member();
    const { room, sub } = await pairing(me);
    const now = Date.UTC(2026, 11, 6, 12, 0, 0);
    vi.spyOn(Date, "now").mockReturnValue(now);
    await report({ reportId: "stale", room, sub, messages: 0, devices: [CODE_A, CODE_B] });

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

  it("發憑證讀同一份回報:用量回報達上限後領憑證回 relay_quota_exhausted;已滿 3 支裝置回 relay_device_limit", async () => {
    const me = await member();
    const key = newKey();
    await api("POST", "/v1/members/me/relay-pairings", { accessToken: me.accessToken, body: { keyHash: await hashOf(key) } });
    const row = await env.DB.prepare("SELECT room_id FROM relay_pairings").first<{ room_id: string }>();
    const anon = await env.DB.prepare("SELECT relay_anon_id FROM members WHERE id = ?").bind(me.id).first<{ relay_anon_id: string }>();
    const now = Date.now();
    await env.DB.prepare("INSERT INTO devices (id, member_id, platform, created_at, last_seen_at) VALUES ('device-1', ?, 'ios', ?, ?)").bind(me.id, now, now).run();
    await env.DB.prepare("UPDATE members SET daily_relay_limit = 100 WHERE id = ?").bind(me.id).run();
    const keyHash = await hashOf(key);

    await report({ reportId: "full", room: row!.room_id, sub: anon!.relay_anon_id, messages: 0, devices: [CODE_A, CODE_B, CODE_C] });
    const full = await api("POST", "/v1/members/me/relay-tickets", { accessToken: me.accessToken, body: { keyHash, deviceId: "device-1" } });
    await report({ reportId: "used", room: row!.room_id, sub: anon!.relay_anon_id, messages: 100, devices: [] });
    const exhausted = await api("POST", "/v1/members/me/relay-tickets", { accessToken: me.accessToken, body: { keyHash, deviceId: "device-1" } });

    expect(full.status).toBe(409);
    expect(full.body.error.code).toBe("relay_device_limit");
    expect(exhausted.status).toBe(429);
    expect(exhausted.body.error.code).toBe("relay_quota_exhausted");
  });
});
