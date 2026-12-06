import { nextUtcMidnight } from "./daily-limit";

/// 中繼開通與用量(#66、ADR-0019)。

/// 每位會員每個 UTC 日最多幾則入站訊息:會員欄位有值用它,NULL 用預設。
export const DEFAULT_DAILY_RELAY_LIMIT = 100_000;

/// 會員快照的 `relayUsage`:今日上限、已用則數、下次歸零的時間(UTC 0:00,ISO 8601)。形狀比照 `pushUsage`。
/// `used` 在中繼服務回報用量之前(#76)恆為 0。
export type RelayUsage = { limit: number; used: number; resetsAt: string };

export type RelayView = { relayMode: boolean; relayUsage: RelayUsage };

export async function relayView(env: Env, memberId: string): Promise<RelayView> {
  const row = await env.DB.prepare("SELECT relay_mode, daily_relay_limit FROM members WHERE id = ?")
    .bind(memberId)
    .first<{ relay_mode: number; daily_relay_limit: number | null }>();
  return {
    relayMode: row?.relay_mode === 1,
    relayUsage: {
      limit: row?.daily_relay_limit ?? DEFAULT_DAILY_RELAY_LIMIT,
      used: 0,
      resetsAt: new Date(nextUtcMidnight(Date.now())).toISOString(),
    },
  };
}

/// 新的匿名識別:16 個隨機位元組的小寫 hex(32 字元)。
export function newRelayAnonId(): string {
  return [...crypto.getRandomValues(new Uint8Array(16))].map((byte) => byte.toString(16).padStart(2, "0")).join("");
}
