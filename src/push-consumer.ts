import { findPairing, acceptsKind, type Pairing } from "./pairing";
import { apnsPayload, kindOf, noticeDailyLimit, reserveDedup, type QueuedPushBody, type Reservation } from "./push";
import { deliverWithDailyLimit } from "./push-delivery";
import { isAlwaysDelivered, KIND, type KindCode } from "./push-kinds";
import { openPreview } from "./push-preview";
import { PUSH_QUEUE_MAX_RETRIES, PUSH_QUEUE_RETRY_DELAY_SECONDS, type QueuedPush } from "./push-queue";

/// 推播佇列的消費端(purrdr.server#52、purrdr.ios#ADR-0004)。佇列至少送一次,所以每則訊息都要冪等:
/// 送出前先登記訊息 id(claim),已登記的直接 ack;只有確定沒送出才釋放登記與去重、每日則數,重試只會送一次。

const DELIVERED_RETENTION_MS = 24 * 60 * 60_000;

/// 一次投遞嘗試的處置:`failed` 才需要釋放登記並依 `retryable` 重試;其餘都已結案。
type Disposition =
  | { kind: "delivered"; limitNotice: DailyLimitNotice | null }
  /// 去重登記已被別則占用,不送。
  | { kind: "duplicate" }
  /// 今日已達上限或權杖已失效:重試也不會成功。
  | { kind: "dropped"; limitNotice: DailyLimitNotice | null }
  | { kind: "failed"; retryable: boolean; reason: string };
type DailyLimitNotice = { limit: number; day: string };

export async function consumePushBatch(env: Env, batch: MessageBatch<unknown>): Promise<void> {
  await env.DB.prepare("DELETE FROM push_delivered_messages WHERE delivered_at < ?").bind(Date.now() - DELIVERED_RETENTION_MS).run();
  for (const message of batch.messages) {
    try {
      await consumeMessage(env, message);
    } catch (error) {
      // 連找得到配對、記錄失敗原因都做不到的非預期錯誤:交給佇列重試。
      console.error("push queue consumer failed", error);
      message.retry({ delaySeconds: PUSH_QUEUE_RETRY_DELAY_SECONDS });
    }
  }
}

function isQueuedPush(body: unknown): body is QueuedPush {
  const candidate = body as Partial<QueuedPush> | null;
  return (
    typeof candidate === "object" &&
    candidate !== null &&
    typeof candidate.id === "string" &&
    typeof candidate.keyHash === "string" &&
    typeof candidate.expiresAt === "number" &&
    typeof candidate.push === "object" &&
    candidate.push !== null
  );
}

async function consumeMessage(env: Env, message: Message<unknown>): Promise<void> {
  if (!isQueuedPush(message.body)) {
    console.error("push queue dropped a malformed message", message.id);
    message.ack();
    return;
  }
  const queued = message.body;
  const now = Date.now();
  if (now > queued.expiresAt) {
    message.ack();
    return;
  }
  // 撤銷配對、刪除帳號後配對已不在;關掉這個種類也不送。
  const pairing = await findPairing(env, queued.keyHash);
  const body = queued.push as QueuedPushBody;
  const kind = queuedKind(body);
  if (pairing === null || !(kind === "test" || isAlwaysDelivered(kind) || (await acceptsKind(env, pairing, kind)))) {
    message.ack();
    return;
  }
  if (!(await claimMessage(env, queued.id, pairing.member_id, now))) {
    message.ack();
    return;
  }
  const disposition = await attemptDelivery(env, queued, body, pairing, now);
  switch (disposition.kind) {
    case "delivered":
      await noticeLimitBestEffort(env, pairing, queued.keyHash, disposition.limitNotice);
      await env.DB.prepare("DELETE FROM push_delivery_failures WHERE message_id = ?").bind(queued.id).run();
      message.ack();
      return;
    case "dropped":
      await noticeLimitBestEffort(env, pairing, queued.keyHash, disposition.limitNotice);
      message.ack();
      return;
    case "duplicate":
      message.ack();
      return;
    case "failed":
      await releaseClaim(env, queued.id);
      await recordFailure(env, message, queued, body, pairing, disposition);
      return;
  }
}

/// 登記這則訊息(INSERT OR IGNORE):回 false 表示已登記過(重複投遞)。
async function claimMessage(env: Env, messageId: string, memberId: string, now: number): Promise<boolean> {
  const claimed = await env.DB.prepare("INSERT OR IGNORE INTO push_delivered_messages (message_id, member_id, delivered_at) VALUES (?, ?, ?)").bind(messageId, memberId, now).run();
  return claimed.meta.changes === 1;
}

async function releaseClaim(env: Env, messageId: string): Promise<void> {
  await env.DB.prepare("DELETE FROM push_delivered_messages WHERE message_id = ?").bind(messageId).run();
}

/// 這則訊息的種類(偏好判斷與死信紀錄共用):測試通知不看偏好;「長時間工作完成」以它自己的種類計。
export type FailureKind = KindCode | "test";

function queuedKind(body: QueuedPushBody): FailureKind {
  if (body.kind === "test") {
    return "test";
  }
  return "longWork" in body && body.longWork === true ? KIND.longWorkDone : kindOf(body);
}

/// 去重登記 → 每日則數 → APNs;任何沒送出的結果都釋放去重登記(每日則數由 `deliverWithDailyLimit` 還回)。
async function attemptDelivery(env: Env, queued: QueuedPush, body: QueuedPushBody, pairing: Pairing, now: number): Promise<Disposition> {
  let reservation: Reservation | null = null;
  try {
    reservation = await reserveDedup(env, body, queued.keyHash, pairing.member_id, now);
    if (reservation === null) {
      return { kind: "duplicate" };
    }
    const disposition = await sendToApns(env, queued, body, pairing, now);
    if (disposition.kind !== "delivered") {
      await reservation.release();
    }
    return disposition;
  } catch (error) {
    await reservation?.release();
    return { kind: "failed", retryable: true, reason: error instanceof Error ? error.message || error.name : String(error) };
  }
}

async function sendToApns(env: Env, queued: QueuedPush, body: QueuedPushBody, pairing: Pairing, now: number): Promise<Disposition> {
  const preview = await previewOf(env, body, queued.keyHash, pairing);
  const delivery = await deliverWithDailyLimit(env, pairing, queued.keyHash, await apnsPayload(body, queued.keyHash, pairing.host_name, preview), now);
  switch (delivery.outcome) {
    case "sent":
      return { kind: "delivered", limitNotice: delivery.reservedCount === delivery.limit ? { limit: delivery.limit, day: delivery.day } : null };
    case "limit_reached":
      return { kind: "dropped", limitNotice: { limit: delivery.limit, day: delivery.day } };
    case "refused":
      if (delivery.tokenDead) {
        return { kind: "dropped", limitNotice: null };
      }
      return {
        kind: "failed",
        retryable: delivery.status >= 500 || delivery.status === 429,
        reason: `APNs refused: ${delivery.status} ${delivery.reason}`.trim(),
      };
  }
}

/// 解開排隊時加密的預覽(#70)。使用者在排隊期間關掉 `include_preview`、或密文解不開(金鑰換過、被竄改),都退回固定文字,通知照送。
async function previewOf(env: Env, body: QueuedPushBody, keyHash: string, pairing: Pairing): Promise<string | null> {
  if (body.kind !== "status" || body.previewSealed === undefined || pairing.include_preview !== 1) {
    return null;
  }
  return openPreview(env, keyHash, body.previewSealed);
}

/// 「今日已達上限」通知失敗不影響這則訊息的處置(已送出或已結案)。
async function noticeLimitBestEffort(env: Env, pairing: Pairing, keyHash: string, notice: DailyLimitNotice | null): Promise<void> {
  if (notice === null) {
    return;
  }
  try {
    await noticeDailyLimit(env, pairing, keyHash, notice.limit, notice.day);
  } catch (error) {
    console.error("daily limit notice failed", error);
  }
}

async function recordFailure(
  env: Env,
  message: Message<unknown>,
  queued: QueuedPush,
  body: QueuedPushBody,
  pairing: Pairing,
  failure: Extract<Disposition, { kind: "failed" }>,
): Promise<void> {
  const dead = !failure.retryable || message.attempts > PUSH_QUEUE_MAX_RETRIES;
  await env.DB.prepare(
    `INSERT INTO push_delivery_failures (message_id, member_id, kind, attempts, reason, dead, failed_at) VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7)
     ON CONFLICT (message_id) DO UPDATE SET attempts = excluded.attempts, reason = excluded.reason, dead = excluded.dead, failed_at = excluded.failed_at`,
  )
    .bind(queued.id, pairing.member_id, queuedKind(body), message.attempts, failure.reason, dead ? 1 : 0, Date.now())
    .run();
  if (!failure.retryable) {
    message.ack();
    return;
  }
  // 用盡重試後再 retry 一次,佇列會把它移進死信佇列(原因已記進 push_delivery_failures)。
  message.retry({ delaySeconds: PUSH_QUEUE_RETRY_DELAY_SECONDS });
}
