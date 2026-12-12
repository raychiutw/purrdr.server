import { env } from "cloudflare:workers";
import { describe, expect, it } from "vitest";
import { api, signInWithApple, signInWithGoogle } from "./fakes";

/// 中繼憑證用的匿名 id(purrdr.server#66、ADR-0019):從 HTTP 入口驗證;匿名 id 不能出現在任何回應,只能從 D1 讀。

async function member(subject = "apple-user-1") {
  const signIn = await signInWithApple(subject);
  return { accessToken: signIn.body.accessToken as string, id: signIn.body.member.id as string, signIn };
}

async function anonIdOf(memberId: string): Promise<string | null> {
  const row = await env.DB.prepare("SELECT relay_anon_id FROM members WHERE id = ?").bind(memberId).first<{ relay_anon_id: string | null }>();
  return row?.relay_anon_id ?? null;
}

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
