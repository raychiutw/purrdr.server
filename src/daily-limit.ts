/// 每個會員每個 UTC 日的推播上限(#36):預留、還回與今日用量。

export const DEFAULT_DAILY_PUSH_LIMIT = 100;
const DAY_MS = 24 * 60 * 60_000;

export function utcDay(now: number): string {
  return new Date(now).toISOString().slice(0, 10);
}

/// 下一個 UTC 0:00(Unix epoch 毫秒)。
export function nextUtcMidnight(now: number): number {
  return Math.floor(now / DAY_MS) * DAY_MS + DAY_MS;
}

/// 這個會員每個 UTC 日最多幾則:會員欄位有值用它,NULL 用預設。
export async function dailyLimit(env: Env, memberId: string): Promise<number> {
  const row = await env.DB.prepare("SELECT daily_push_limit FROM members WHERE id = ?").bind(memberId).first<{ daily_push_limit: number | null }>();
  return row?.daily_push_limit ?? DEFAULT_DAILY_PUSH_LIMIT;
}

/// 今日推播用量(會員快照的 `pushUsage`):今日上限、已送則數、下次歸零的時間(UTC 0:00,ISO 8601)。
export type PushUsage = { limit: number; sent: number; resetsAt: string };

export async function pushUsageView(env: Env, memberId: string): Promise<PushUsage> {
  const now = Date.now();
  const [limit, usage] = await Promise.all([
    dailyLimit(env, memberId),
    env.DB.prepare("SELECT sent FROM push_daily_usage WHERE member_id = ? AND day = ?").bind(memberId, utcDay(now)).first<{ sent: number }>(),
  ]);
  return { limit, sent: usage?.sent ?? 0, resetsAt: new Date(nextUtcMidnight(now)).toISOString() };
}

/// 唯讀:今天已用滿上限(之後預留會失敗)。
export async function hasReachedDailyLimit(env: Env, memberId: string, now: number): Promise<boolean> {
  const [limit, usage] = await Promise.all([
    dailyLimit(env, memberId),
    env.DB.prepare("SELECT sent FROM push_daily_usage WHERE member_id = ? AND day = ?").bind(memberId, utcDay(now)).first<{ sent: number }>(),
  ]);
  return (usage?.sent ?? 0) >= limit;
}

/// 預留今天的一則:一個 UPSERT 完成,未滿上限才加一,同時到的請求不會互相蓋掉。回傳預留後今天的則數;已滿回 null。
export async function reserveDailyPush(env: Env, memberId: string, day: string, limit: number): Promise<number | null> {
  const reserved = await env.DB.prepare(
    `INSERT INTO push_daily_usage (member_id, day, sent, limit_notified) SELECT ?1, ?2, 1, 0 WHERE ?3 > 0
     ON CONFLICT (member_id, day) DO UPDATE SET sent = sent + 1 WHERE push_daily_usage.sent < ?3
     RETURNING sent`,
  )
    .bind(memberId, day, limit)
    .first<{ sent: number }>();
  return reserved?.sent ?? null;
}

export async function releaseDailyPush(env: Env, memberId: string, day: string): Promise<void> {
  await env.DB.prepare("UPDATE push_daily_usage SET sent = MAX(sent - 1, 0) WHERE member_id = ? AND day = ?").bind(memberId, day).run();
}
