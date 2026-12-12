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

  it("members 沒有 relay_mode、daily_relay_limit,仍有簽憑證用的 relay_anon_id", async () => {
    const columns = await columnsOf("members");

    expect(columns).not.toContain("relay_mode");
    expect(columns).not.toContain("daily_relay_limit");
    expect(columns).toContain("relay_anon_id");
  });

  it("配對、綁定與權杖清單仍在", async () => {
    for (const table of ["relay_pairings", "relay_bindings", "relay_tokens"]) {
      expect(await tableExists(table)).toBe(true);
    }
  });
});
