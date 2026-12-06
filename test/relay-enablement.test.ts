import { env } from "cloudflare:workers";
import { afterEach, describe, expect, it, vi } from "vitest";
import { api, signInWithApple, signInWithGoogle } from "./fakes";

/// 中繼開通資料與會員查詢(purrdr.server#66、ADR-0019):會員欄位 relay_mode / daily_relay_limit / relay_anon_id,
/// `GET /v1/members/me` 回 relayMode 與 relayUsage。從 HTTP 入口驗證;匿名 id 不能出現在任何回應,只能從 D1 讀。

afterEach(() => {
  vi.restoreAllMocks();
});

async function member(subject = "apple-user-1") {
  const signIn = await signInWithApple(subject);
  return { accessToken: signIn.body.accessToken as string, id: signIn.body.member.id as string, signIn };
}

async function snapshot(accessToken: string) {
  const response = await api("GET", "/v1/members/me", { accessToken });
  expect(response.status).toBe(200);
  return response.body.member as { relayMode: boolean; relayUsage: { limit: number; used: number; resetsAt: string } };
}

async function anonIdOf(memberId: string): Promise<string | null> {
  const row = await env.DB.prepare("SELECT relay_anon_id FROM members WHERE id = ?").bind(memberId).first<{ relay_anon_id: string | null }>();
  return row?.relay_anon_id ?? null;
}

describe("relayMode 與 relayUsage", () => {
  it("新會員預設未開通,上限用預設 100,000、已用 0", async () => {
    const me = await member();
    vi.spyOn(Date, "now").mockReturnValue(Date.UTC(2026, 11, 6, 13, 0, 0));

    expect(await snapshot(me.accessToken)).toMatchObject({
      relayMode: false,
      relayUsage: { limit: 100_000, used: 0, resetsAt: "2026-12-07T00:00:00.000Z" },
    });
  });

  it("營運者用一行 SQL 開通後,relayMode 變 true", async () => {
    const me = await member();

    await env.DB.prepare("UPDATE members SET relay_mode = 1 WHERE id = ?").bind(me.id).run();

    expect((await snapshot(me.accessToken)).relayMode).toBe(true);
  });

  it("每日上限可個別設定;設成 NULL 回到預設", async () => {
    const me = await member();

    await env.DB.prepare("UPDATE members SET daily_relay_limit = 5000 WHERE id = ?").bind(me.id).run();
    expect((await snapshot(me.accessToken)).relayUsage.limit).toBe(5000);

    await env.DB.prepare("UPDATE members SET daily_relay_limit = NULL WHERE id = ?").bind(me.id).run();
    expect((await snapshot(me.accessToken)).relayUsage.limit).toBe(100_000);
  });

  it("resetsAt 是下一個 UTC 0:00:剛好午夜算隔天,23:59:59 仍是同一個午夜", async () => {
    const me = await member();

    vi.spyOn(Date, "now").mockReturnValue(Date.UTC(2026, 11, 6, 23, 59, 59));
    expect((await snapshot(me.accessToken)).relayUsage.resetsAt).toBe("2026-12-07T00:00:00.000Z");

    vi.spyOn(Date, "now").mockReturnValue(Date.UTC(2026, 11, 7, 0, 0, 0));
    expect((await snapshot(me.accessToken)).relayUsage.resetsAt).toBe("2026-12-08T00:00:00.000Z");
  });

  it("登入回應的 member 帶同樣的 relayMode 與 relayUsage", async () => {
    const me = await member();

    expect(me.signIn.body.member).toMatchObject({ relayMode: false, relayUsage: { limit: 100_000, used: 0 } });
  });

  it("未開通的會員仍回 relayUsage(app 以 relayMode 決定顯不顯示)", async () => {
    const me = await member();

    const view = await snapshot(me.accessToken);

    expect(view.relayMode).toBe(false);
    expect(view.relayUsage).toBeDefined();
  });

  it("relay_mode 只能是 0 或 1(資料庫擋下)", async () => {
    const me = await member();

    await expect(env.DB.prepare("UPDATE members SET relay_mode = 2 WHERE id = ?").bind(me.id).run()).rejects.toThrow(/CHECK constraint/i);
  });
});

describe("匿名 id", () => {
  it("每個新會員自動產生,32 個十六進位字元,彼此不同,也不等於會員 id", async () => {
    const a = await member("apple-user-a");
    const b = await member("apple-user-b");

    const idA = await anonIdOf(a.id);
    const idB = await anonIdOf(b.id);

    expect(idA).toMatch(/^[0-9a-f]{32}$/);
    expect(idB).toMatch(/^[0-9a-f]{32}$/);
    expect(idA).not.toBe(idB);
    expect(idA).not.toBe(a.id);
  });

  it("同一會員用另一種登入方式回來,匿名 id 不變", async () => {
    const first = await member("apple-user-c");
    const before = await anonIdOf(first.id);

    await signInWithApple("apple-user-c");

    expect(await anonIdOf(first.id)).toBe(before);
  });

  it("不出現在任何回應:登入、查詢會員、另一種登入都不含", async () => {
    const me = await member("apple-user-d");
    const anonId = (await anonIdOf(me.id))!;
    const google = await signInWithGoogle("google-user-d");
    const responses = [JSON.stringify(me.signIn.body), JSON.stringify((await api("GET", "/v1/members/me", { accessToken: me.accessToken })).body), JSON.stringify(google.body)];

    for (const text of responses) {
      expect(text).not.toContain(anonId);
    }
  });

  it("不重複:資料庫以唯一索引擋下相同的匿名 id", async () => {
    const a = await member("apple-user-e");
    const b = await member("apple-user-f");
    const idA = (await anonIdOf(a.id))!;

    await expect(env.DB.prepare("UPDATE members SET relay_anon_id = ? WHERE id = ?").bind(idA, b.id).run()).rejects.toThrow(/UNIQUE constraint/i);
  });
});
