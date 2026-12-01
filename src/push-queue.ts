/// 推播投遞佇列的訊息與生產端(purrdr.server#52、ADR-0004)。`PUSH_QUEUE_ENABLED` 為 "true" 時 `POST /v1/push` 改入佇列,消費端見 `push-consumer.ts`。

/// 重試次數與間隔(秒):與 `wrangler.jsonc` 消費端設定一致;第 `MAX_RETRIES + 1` 次投遞仍失敗就進死信佇列。
export const PUSH_QUEUE_MAX_RETRIES = 5;
export const PUSH_QUEUE_RETRY_DELAY_SECONDS = 30;
/// 排隊多久後視為過期不送(毫秒):重試總共約 2.5 分鐘,過了這段時間的「需要你」已經是舊消息。
export const PUSH_QUEUE_TTL_MS = 10 * 60_000;

/// 佇列訊息:只有配對雜湊(不是密鑰原文)與通知欄位,不含對話內容;`id` 是消費端冪等的依據。
export type QueuedPush = {
  id: string;
  keyHash: string;
  push: Record<string, unknown>;
  expiresAt: number;
};

export function pushQueueEnabled(env: Env): boolean {
  return env.PUSH_QUEUE_ENABLED === "true";
}

export async function enqueuePush(env: Env, keyHash: string, push: Record<string, unknown>, now: number): Promise<void> {
  const message: QueuedPush = { id: crypto.randomUUID(), keyHash, push, expiresAt: now + PUSH_QUEUE_TTL_MS };
  await env.PUSH_QUEUE.send(message);
}
