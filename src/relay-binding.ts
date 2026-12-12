import { ApiError, invalid, readJson, requireString } from "./http";
import { normalizeRelayUrl } from "./relay-url";
import { minimumRelayVersion, relayUpdateRequired } from "./relay-version";
import { parseDeviceId } from "./tokens";

/// 會員綁定 Cloudflare 帳號(#98、ADR-0021)。只存非機密資料,不存 Cloudflare API 權杖或其雜湊。

const ACCOUNT_ID = /^[0-9a-f]{32}$/;
const TOKEN_ID = /^[A-Za-z0-9_-]{1,64}$/;
const MAX_VERSION_LENGTH = 64;

export type RelayBindingToken = { tokenId: string; expiresAt: string | null; deviceId: string; reportedAt: string };
export type RelayBinding = {
  accountId: string;
  relayUrl: string;
  relayVersion: string;
  updatedDeviceId: string;
  updatedAt: string;
  /** 這個 Cloudflare 帳號是否還有其他會員綁定(有的話 app 不能刪帳號裡的 Worker)。 */
  sharedWithOtherMembers: boolean;
  /** 中繼版本低於營運者設定的最低版本(#100);沒設最低版本時永遠是 false。 */
  updateRequired: boolean;
  /** 營運者設定的最低中繼版本,沒設是 null。 */
  minRelayVersion: string | null;
  tokens: RelayBindingToken[];
};

type BindingRow = { cf_account_id: string; relay_url: string; relay_version: string; updated_device_id: string; updated_at: number };

/// 取出請求裡的 `deviceId`(格式不對或缺少回 400)。
export function requireDeviceId(value: unknown): string {
  const deviceId = parseDeviceId(value);
  if (deviceId === undefined) {
    throw invalid("Missing field: deviceId.");
  }
  return deviceId;
}

/// 裝置要是會員自己、沒撤銷的,否則 404 `device_not_found`。
export async function assertOwnDevice(env: Env, memberId: string, deviceId: string): Promise<void> {
  const device = await env.DB.prepare("SELECT 1 AS found FROM devices WHERE id = ? AND member_id = ? AND revoked_at IS NULL").bind(deviceId, memberId).first();
  if (device === null) {
    throw new ApiError(404, "device_not_found", "This device isn't registered to your account.");
  }
}

async function requireOwnDevice(env: Env, memberId: string, value: unknown): Promise<string> {
  const deviceId = requireDeviceId(value);
  await assertOwnDevice(env, memberId, deviceId);
  return deviceId;
}

/// 會員目前的綁定狀態;沒綁定是 null。
export async function relayBindingView(env: Env, memberId: string): Promise<RelayBinding | null> {
  const row = await env.DB.prepare("SELECT cf_account_id, relay_url, relay_version, updated_device_id, updated_at FROM relay_bindings WHERE member_id = ?")
    .bind(memberId)
    .first<BindingRow>();
  if (row === null) {
    return null;
  }
  const others = await env.DB.prepare("SELECT 1 AS found FROM relay_bindings WHERE cf_account_id = ? AND member_id != ? LIMIT 1")
    .bind(row.cf_account_id, memberId)
    .first();
  const minRelayVersion = minimumRelayVersion(env);
  const { results: tokens } = await env.DB.prepare("SELECT token_id, expires_at, device_id, reported_at FROM relay_tokens WHERE member_id = ? ORDER BY reported_at, token_id")
    .bind(memberId)
    .all<{ token_id: string; expires_at: number | null; device_id: string; reported_at: number }>();
  return {
    accountId: row.cf_account_id,
    relayUrl: row.relay_url,
    relayVersion: row.relay_version,
    updatedDeviceId: row.updated_device_id,
    updatedAt: new Date(row.updated_at).toISOString(),
    sharedWithOtherMembers: others !== null,
    updateRequired: relayUpdateRequired(minRelayVersion, row.relay_version),
    minRelayVersion,
    tokens: tokens.map((token) => ({
      tokenId: token.token_id,
      expiresAt: token.expires_at === null ? null : new Date(token.expires_at).toISOString(),
      deviceId: token.device_id,
      reportedAt: new Date(token.reported_at).toISOString(),
    })),
  };
}

/// 綁定或更新綁定:body `{ accountId, relayUrl, relayVersion, deviceId }`。換帳號時清掉舊帳號的權杖清單。
export async function putRelayBinding(env: Env, memberId: string, request: Request): Promise<RelayBinding> {
  const body = await readJson(request);
  const accountId = requireString(body, "accountId");
  if (!ACCOUNT_ID.test(accountId)) {
    throw invalid("accountId must be 32 lowercase hex characters.");
  }
  const relayUrl = normalizeRelayUrl(requireString(body, "relayUrl"));
  if (relayUrl === null) {
    throw invalid("relayUrl must be wss://<host> without a path, query or credentials.");
  }
  const relayVersion = requireString(body, "relayVersion").trim();
  if (relayVersion === "" || relayVersion.length > MAX_VERSION_LENGTH) {
    throw invalid(`relayVersion must be 1-${MAX_VERSION_LENGTH} characters.`);
  }
  const deviceId = await requireOwnDevice(env, memberId, body.deviceId);

  const previous = await env.DB.prepare("SELECT cf_account_id FROM relay_bindings WHERE member_id = ?").bind(memberId).first<{ cf_account_id: string }>();
  const statements = [
    env.DB.prepare(
      `INSERT INTO relay_bindings (member_id, cf_account_id, relay_url, relay_version, updated_device_id, updated_at) VALUES (?1, ?2, ?3, ?4, ?5, ?6)
       ON CONFLICT (member_id) DO UPDATE SET cf_account_id = ?2, relay_url = ?3, relay_version = ?4, updated_device_id = ?5, updated_at = ?6`,
    ).bind(memberId, accountId, relayUrl, relayVersion, deviceId, Date.now()),
  ];
  if (previous !== null && previous.cf_account_id !== accountId) {
    statements.unshift(env.DB.prepare("DELETE FROM relay_tokens WHERE member_id = ?").bind(memberId));
  }
  await env.DB.batch(statements);
  return (await relayBindingView(env, memberId))!;
}

/// 解綁(冪等):連權杖清單一起清掉。
export async function deleteRelayBinding(env: Env, memberId: string): Promise<void> {
  await env.DB.batch([
    env.DB.prepare("DELETE FROM relay_tokens WHERE member_id = ?").bind(memberId),
    env.DB.prepare("DELETE FROM relay_bindings WHERE member_id = ?").bind(memberId),
  ]);
}

/// 回報權杖 ID 與到期日(可為空):body `{ tokenId, expiresAt, deviceId }`。同一權杖 ID 只一筆,重報就更新。
export async function reportRelayToken(env: Env, memberId: string, request: Request): Promise<RelayBinding> {
  const body = await readJson(request);
  const tokenId = requireString(body, "tokenId");
  if (!TOKEN_ID.test(tokenId)) {
    throw invalid("tokenId must be 1-64 characters of letters, digits, '_' or '-'.");
  }
  let expiresAt: number | null = null;
  if (body.expiresAt !== undefined && body.expiresAt !== null) {
    expiresAt = typeof body.expiresAt === "string" ? Date.parse(body.expiresAt) : Number.NaN;
    if (Number.isNaN(expiresAt)) {
      throw invalid("expiresAt must be an ISO 8601 date string or null.");
    }
  }
  const deviceId = await requireOwnDevice(env, memberId, body.deviceId);
  const bound = await env.DB.prepare("SELECT 1 AS found FROM relay_bindings WHERE member_id = ?").bind(memberId).first();
  if (bound === null) {
    throw new ApiError(409, "relay_not_bound", "Bind a Cloudflare account before reporting a token.");
  }
  await env.DB.prepare(
    `INSERT INTO relay_tokens (member_id, token_id, expires_at, device_id, reported_at) VALUES (?1, ?2, ?3, ?4, ?5)
     ON CONFLICT (member_id, token_id) DO UPDATE SET expires_at = ?3, device_id = ?4, reported_at = ?5`,
  )
    .bind(memberId, tokenId, expiresAt, deviceId, Date.now())
    .run();
  return (await relayBindingView(env, memberId))!;
}

/// 發憑證用:會員綁定的中繼網址;版本低於最低版本時另帶 `updateRequired` 與 `minRelayVersion`(#100)。沒綁定回 409 `relay_not_bound`,不發憑證。
export async function requireRelayTarget(
  env: Env,
  memberId: string,
): Promise<{ relayUrl: string; updateRequired?: true; minRelayVersion?: string }> {
  const row = await env.DB.prepare("SELECT relay_url, relay_version FROM relay_bindings WHERE member_id = ?")
    .bind(memberId)
    .first<{ relay_url: string; relay_version: string }>();
  if (row === null) {
    throw new ApiError(409, "relay_not_bound", "Bind a Cloudflare account before getting a relay ticket.");
  }
  const minRelayVersion = minimumRelayVersion(env);
  const outdated = minRelayVersion !== null && relayUpdateRequired(minRelayVersion, row.relay_version);
  return { relayUrl: row.relay_url, ...(outdated ? { updateRequired: true as const, minRelayVersion } : {}) };
}
