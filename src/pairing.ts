import { ApiError } from "./http";
import type { ApnsTarget } from "./apns";
import { activeKindCodes, storedKinds, type KindCode } from "./push-kinds";

/// 推播配對:查詢、種類偏好與撤銷錯誤(purrdr.ios#ADR-0004)。

export type Pairing = ApnsTarget & {
  member_id: string;
  kinds: string;
  host_name: string | null;
  limit_notified_day: string | null;
  /// 1 = 這組配對的「完成」「需要你」帶最後回覆的開頭(#70);預設 0。
  include_preview: number;
};

/// 配對密鑰(64 位小寫 hex = 32 bytes)的雜湊：那 32 bytes 的 SHA-256,小寫 hex。
export async function pairingKeyHash(key: string): Promise<string> {
  const bytes = new Uint8Array(key.length / 2);
  for (let index = 0; index < bytes.length; index += 1) {
    bytes[index] = parseInt(key.slice(index * 2, index * 2 + 2), 16);
  }
  const digest = await crypto.subtle.digest("SHA-256", bytes);
  return [...new Uint8Array(digest)].map((byte) => byte.toString(16).padStart(2, "0")).join("");
}

export async function findPairing(env: Env, keyHash: string): Promise<Pairing | null> {
  return env.DB.prepare(
    `SELECT p.member_id, d.push_token AS device_token, d.push_environment AS environment, p.kinds, p.host_name, p.limit_notified_day, p.include_preview
     FROM push_pairings p JOIN devices d ON d.id = p.device_id WHERE p.key_hash = ?`,
  )
    .bind(keyHash)
    .first<Pairing>();
}

/// 找配對;找不到時比照 /v1/push:撤銷過的回一次 410(外掛收到後會清掉本機配對),其餘 404。
export async function requirePairing(env: Env, keyHash: string): Promise<Pairing> {
  const pairing = await findPairing(env, keyHash);
  if (pairing !== null) {
    return pairing;
  }
  const revoked = await env.DB.prepare("DELETE FROM revoked_push_pairings WHERE key_hash = ? RETURNING key_hash").bind(keyHash).first();
  if (revoked !== null) {
    throw pairingRevoked();
  }
  throw new ApiError(404, "pairing_not_found", "This pairing isn't registered. Turn notifications on again in Purrdr.");
}

export function pairingRevoked(): ApiError {
  return new ApiError(410, "pairing_revoked", "This device no longer accepts notifications. Turn notifications on again in Purrdr.");
}

/// 這組配對目前收不收這個種類:種類要還在清單裡(沒停用)而且在配對的偏好內。
export async function acceptsKind(env: Env, pairing: Pairing, kind: KindCode): Promise<boolean> {
  return storedKinds(pairing.kinds, await activeKindCodes(env)).includes(kind);
}
