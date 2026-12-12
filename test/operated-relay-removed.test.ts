import { env } from "cloudflare:workers";
import { describe, expect, it } from "vitest";
import { api, signInWithApple } from "./fakes";

/// 停用 Purrdr 營運的中繼(purrdr.server#101、ADR-0021):開通、用量與依舊表的判斷都不存在了。

async function columnsOf(table: string): Promise<string[]> {
  const { results } = await env.DB.prepare(`SELECT name FROM pragma_table_info('${table}')`).all<{ name: string }>();
  return results.map((column) => column.name);
}

async function tableExists(table: string): Promise<boolean> {
  return (await env.DB.prepare("SELECT 1 AS found FROM sqlite_master WHERE type = 'table' AND name = ?").bind(table).first()) !== null;
}

describe("會員快照", () => {
  it("登入與查詢都不再帶 relayMode、relayUsage", async () => {
    const signIn = await signInWithApple("apple-user-1");
    const snapshot = await api("GET", "/v1/members/me", { accessToken: signIn.body.accessToken });

    for (const member of [signIn.body.member, snapshot.body.member]) {
      expect(member).not.toHaveProperty("relayMode");
      expect(member).not.toHaveProperty("relayUsage");
    }
  });
});

describe("資料表", () => {
  it.each(["relay_reports", "relay_daily_usage", "relay_room_devices"])("用量資料表 %s 已刪除", async (table) => {
    expect(await tableExists(table)).toBe(false);
  });

  it("members 沒有任何中繼欄位", async () => {
    const columns = await columnsOf("members");

    for (const column of ["relay_mode", "daily_relay_limit", "relay_anon_id"]) {
      expect(columns).not.toContain(column);
    }
  });

  it.each(["relay_pairings", "relay_bindings", "relay_tokens"])("中繼資料表 %s 已刪除", async (table) => {
    expect(await tableExists(table)).toBe(false);
  });
});

describe("中繼 API(#107)", () => {
  it.each([
    ["POST", "/v1/members/me/relay-pairings"],
    ["DELETE", "/v1/members/me/relay-pairings/abc"],
    ["GET", "/v1/members/me/relay-binding"],
    ["PUT", "/v1/members/me/relay-binding"],
    ["DELETE", "/v1/members/me/relay-binding"],
    ["POST", "/v1/members/me/relay-binding/tokens"],
    ["POST", "/v1/members/me/relay-tickets"],
    ["GET", "/v1/relay/jwks"],
    ["POST", "/v1/relay/host-ticket"],
  ])("%s %s 回 404", async (method, path) => {
    const signIn = await signInWithApple("apple-user-1");
    const response = await api(method, path, { accessToken: signIn.body.accessToken, body: method === "GET" || method === "DELETE" ? undefined : {} });

    expect(response.status).toBe(404);
  });

  it("登入新會員與刪除帳號仍正常", async () => {
    const signIn = await signInWithApple("apple-user-1");
    expect(signIn.status).toBe(200);

    const deleted = await api("DELETE", "/v1/members/me", { accessToken: signIn.body.accessToken });
    expect(deleted.status).toBe(204);
  });
});
