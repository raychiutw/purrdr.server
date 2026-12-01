import { apnsReason, DEAD_TOKEN_REASONS, deliverToApns, type ApnsTarget } from "./apns";
import { dailyLimit, releaseDailyPush, reserveDailyPush, utcDay } from "./daily-limit";
import type { Pairing } from "./pairing";

/// 「預留每日則數 → 送 APNs → 沒送到還回 → 權杖失效刪配對」只寫在這裡;`push.ts` 與 `presence.ts` 共用。

export type Delivery =
  | { outcome: "sent"; reservedCount: number; limit: number; day: string }
  /// 今天已達上限:沒預留、沒送。
  | { outcome: "limit_reached"; limit: number; day: string }
  /// APNs 拒絕:每日則數已還回;`tokenDead` 時配對已刪除。
  | { outcome: "refused"; status: number; reason: string; tokenDead: boolean };

/// 連不上 APNs 時先還回每日則數再把例外拋出。
export async function deliverWithDailyLimit(env: Env, pairing: Pairing, keyHash: string, payload: Record<string, unknown>, now: number): Promise<Delivery> {
  const limit = await dailyLimit(env, pairing.member_id);
  const day = utcDay(now);
  const reservedCount = await reserveDailyPush(env, pairing.member_id, day, limit);
  if (reservedCount === null) {
    return { outcome: "limit_reached", limit, day };
  }
  let response: Response;
  try {
    response = await deliverToApns(env, pairing, payload);
  } catch (error) {
    await releaseDailyPush(env, pairing.member_id, day);
    throw error;
  }
  if (response.ok) {
    return { outcome: "sent", reservedCount, limit, day };
  }
  await releaseDailyPush(env, pairing.member_id, day);
  const reason = await apnsReason(response);
  const tokenDead = response.status === 410 || DEAD_TOKEN_REASONS.has(reason);
  if (tokenDead) {
    await env.DB.prepare("DELETE FROM push_pairings WHERE key_hash = ?").bind(keyHash).run();
  }
  return { outcome: "refused", status: response.status, reason, tokenDead };
}

/// Live Activity 權杖(#54):app 註冊、每支裝置一個。
export type ActivityTarget = ApnsTarget & { deviceId: string };

/// 送一則 Live Activity 更新:不算每日則數(更新頻繁,有 Apple 自己的額度)、不重試(狀態以最新一次合成為準);
/// 權杖失效就刪除;連不上 APNs 不拋錯。回傳有沒有送到。
export async function deliverLiveActivity(env: Env, target: ActivityTarget, payload: Record<string, unknown>, priority: "5" | "10"): Promise<boolean> {
  let response: Response;
  try {
    response = await deliverToApns(env, target, payload, { pushType: "liveactivity", priority });
  } catch {
    return false;
  }
  if (response.ok) {
    return true;
  }
  const reason = await apnsReason(response);
  if (response.status === 410 || DEAD_TOKEN_REASONS.has(reason)) {
    await env.DB.prepare("DELETE FROM live_activity_tokens WHERE device_id = ?").bind(target.deviceId).run();
  }
  return false;
}
