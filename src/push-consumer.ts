import { findPairing, acceptsKind, type Pairing } from "./pairing";
import { apnsPayload, kindOf, noticeDailyLimit, reserveDedup, type QueuedPushBody } from "./push";
import { deliverWithDailyLimit } from "./push-delivery";
import { KIND } from "./push-kinds";
import { PUSH_QUEUE_MAX_RETRIES, PUSH_QUEUE_RETRY_DELAY_SECONDS, type QueuedPush } from "./push-queue";

/// 推播佇列的消費端(purrdr.server#52、ADR-0004)。佇列至少送一次,所以每則訊息都要冪等:
/// 已送過的訊息 id 直接 ack;失敗時還回去重登記與每日則數(`deliverWithDailyLimit` 負責後者),重試才不會被當成送過。

const DELIVERED_RETENTION_MS = 24 * 60 * 60_000;

/// 失敗的處置:暫時性的重試(用盡進死信),永久性的記為死信、不再重試。
class DeliveryFailure extends Error {
  constructor(
    message: string,
    readonly retryable: boolean,
  ) {
    super(message);
  }
}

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
  const alreadyDelivered = await env.DB.prepare("SELECT 1 AS delivered FROM push_delivered_messages WHERE message_id = ?").bind(queued.id).first();
  if (alreadyDelivered !== null) {
    message.ack();
    return;
  }
  // 撤銷配對、刪除帳號後配對已不在;關掉這個種類也不送。
  const pairing = await findPairing(env, queued.keyHash);
  const body = queued.push as QueuedPushBody;
  if (pairing === null || !(await acceptsPushKind(env, pairing, body))) {
    message.ack();
    return;
  }
  const reservation = await reserveDedup(env, body, queued.keyHash, pairing.member_id, now);
  if (reservation === null) {
    message.ack();
    return;
  }
  try {
    await deliver(env, queued, body, pairing, now);
  } catch (error) {
    await reservation.release();
    await handleFailure(env, message, queued, body, pairing, error);
    return;
  }
  await env.DB.prepare("INSERT OR IGNORE INTO push_delivered_messages (message_id, member_id, delivered_at) VALUES (?, ?, ?)").bind(queued.id, pairing.member_id, now).run();
  await env.DB.prepare("DELETE FROM push_delivery_failures WHERE message_id = ?").bind(queued.id).run();
  message.ack();
}

/// 測試通知是使用者剛按下去的,不看種類偏好;其餘照配對目前的偏好(「長時間工作完成」以它自己的種類計)。
async function acceptsPushKind(env: Env, pairing: Pairing, body: QueuedPushBody): Promise<boolean> {
  if (body.kind === "test") {
    return true;
  }
  const kind = "longWork" in body && body.longWork === true ? KIND.longWorkDone : kindOf(body);
  return acceptsKind(env, pairing, kind);
}

/// 送一則:每日上限已滿算處理完成(不重試、不補送);APNs 拒絕與連不上以 `DeliveryFailure` 拋出,由呼叫端還回登記。
async function deliver(env: Env, queued: QueuedPush, body: QueuedPushBody, pairing: Pairing, now: number): Promise<void> {
  const delivery = await deliverWithDailyLimit(env, pairing, queued.keyHash, await apnsPayload(body, queued.keyHash, pairing.host_name), now);
  switch (delivery.outcome) {
    case "sent":
      if (delivery.reservedCount === delivery.limit) {
        await noticeDailyLimit(env, pairing, queued.keyHash, delivery.limit, delivery.day);
      }
      return;
    case "limit_reached":
      await noticeDailyLimit(env, pairing, queued.keyHash, delivery.limit, delivery.day);
      throw new DropQuietly();
    case "refused": {
      if (delivery.tokenDead) {
        throw new DropQuietly();
      }
      const retryable = delivery.status >= 500 || delivery.status === 429;
      throw new DeliveryFailure(`APNs refused: ${delivery.status} ${delivery.reason}`.trim(), retryable);
    }
  }
}

/// 不是錯誤:今天已達上限、權杖已失效(配對已刪),重試也不會成功,直接結案。
class DropQuietly extends Error {}

async function handleFailure(env: Env, message: Message<unknown>, queued: QueuedPush, body: QueuedPushBody, pairing: Pairing, error: unknown): Promise<void> {
  if (error instanceof DropQuietly) {
    message.ack();
    return;
  }
  const retryable = error instanceof DeliveryFailure ? error.retryable : true;
  const reason = error instanceof Error ? (error.message || error.name) : String(error);
  const exhausted = message.attempts > PUSH_QUEUE_MAX_RETRIES;
  const dead = !retryable || exhausted;
  await env.DB.prepare(
    `INSERT INTO push_delivery_failures (message_id, member_id, kind, attempts, reason, dead, failed_at) VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7)
     ON CONFLICT (message_id) DO UPDATE SET attempts = excluded.attempts, reason = excluded.reason, dead = excluded.dead, failed_at = excluded.failed_at`,
  )
    .bind(queued.id, pairing.member_id, failureKind(body), message.attempts, reason, dead ? 1 : 0, Date.now())
    .run();
  if (!retryable) {
    message.ack();
    return;
  }
  // 用盡重試後再 retry 一次,佇列會把它移進死信佇列(原因已在上面記進 push_delivery_failures)。
  message.retry({ delaySeconds: PUSH_QUEUE_RETRY_DELAY_SECONDS });
}

function failureKind(body: QueuedPushBody): string {
  return body.kind === "test" ? "test" : "longWork" in body && body.longWork === true ? KIND.longWorkDone : kindOf(body);
}
