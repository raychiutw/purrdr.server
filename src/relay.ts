import { nextUtcMidnight, utcDay } from "./daily-limit";

/// 中繼開通與用量(#66、ADR-0019)。

/// 每位會員每個 UTC 日最多幾則入站訊息:會員欄位有值用它,NULL 用預設。
export const DEFAULT_DAILY_RELAY_LIMIT = 100_000;
/// 每台主機最多同時連幾支 app 裝置。
export const RELAY_DEVICE_LIMIT = 3;
/// 中繼服務回報的連線裝置紀錄超過這麼久沒更新,視為沒有(中繼服務停止回報時不會卡住新連線)。
export const DEVICE_REPORT_FRESH_MS = 3 * 60_000;

/// 會員快照的 `relayUsage`:今日上限、已用則數、下次歸零的時間(UTC 0:00,ISO 8601)。形狀比照 `pushUsage`。
/// `used` 來自中繼服務的回報(`relay-usage.ts`);沒有回報時是 0。
/// `hosts` 是這位會員每台沒撤銷的中繼配對(依建立順序):主機名稱(沒取名是 null)、目前連線中的 app 裝置數、上限。
export type RelayHostUsage = { name: string | null; devices: number; deviceLimit: number };
export type RelayUsage = { limit: number; used: number; resetsAt: string; hosts: RelayHostUsage[] };

export type RelayView = { relayMode: boolean; relayUsage: RelayUsage };

/// 今天(UTC)已用的入站訊息數:中繼服務回報後寫入 `relay_daily_usage`(#76),沒有紀錄就是 0。
export async function relayUsedToday(env: Env, memberId: string, now: number): Promise<number> {
  const row = await env.DB.prepare("SELECT used FROM relay_daily_usage WHERE member_id = ? AND day = ?").bind(memberId, utcDay(now)).first<{ used: number }>();
  return row?.used ?? 0;
}

/// 今天(UTC)還剩幾則額度:會員上限(NULL 用預設)減已用,最低 0。
export async function relayRemainingToday(env: Env, memberId: string, now: number): Promise<number> {
  const row = await env.DB.prepare("SELECT daily_relay_limit FROM members WHERE id = ?").bind(memberId).first<{ daily_relay_limit: number | null }>();
  const limit = row?.daily_relay_limit ?? DEFAULT_DAILY_RELAY_LIMIT;
  return Math.max(0, limit - (await relayUsedToday(env, memberId, now)));
}

export async function relayView(env: Env, memberId: string): Promise<RelayView> {
  const now = Date.now();
  const row = await env.DB.prepare("SELECT relay_mode, daily_relay_limit FROM members WHERE id = ?")
    .bind(memberId)
    .first<{ relay_mode: number; daily_relay_limit: number | null }>();
  const { results: hosts } = await env.DB.prepare(
    `SELECT p.host_name,
       (SELECT COUNT(*) FROM relay_room_devices d WHERE d.room_id = p.room_id AND d.reported_at >= ?) AS devices
     FROM relay_pairings p WHERE p.member_id = ? AND p.revoked_at IS NULL ORDER BY p.created_at, p.id`,
  )
    .bind(now - DEVICE_REPORT_FRESH_MS, memberId)
    .all<{ host_name: string | null; devices: number }>();
  return {
    relayMode: row?.relay_mode === 1,
    relayUsage: {
      limit: row?.daily_relay_limit ?? DEFAULT_DAILY_RELAY_LIMIT,
      used: await relayUsedToday(env, memberId, now),
      resetsAt: new Date(nextUtcMidnight(now)).toISOString(),
      hosts: hosts.map((host) => ({ name: host.host_name, devices: host.devices, deviceLimit: RELAY_DEVICE_LIMIT })),
    },
  };
}

/// 新的匿名識別:16 個隨機位元組的小寫 hex(32 字元)。
export function newRelayAnonId(): string {
  return [...crypto.getRandomValues(new Uint8Array(16))].map((byte) => byte.toString(16).padStart(2, "0")).join("");
}
