import { calculateJwkThumbprint, exportJWK, importPKCS8, importSPKI, SignJWT, type JWK } from "jose";
import { nextUtcMidnight } from "./daily-limit";
import { MAX_HOST_NAME_LENGTH, readLabel } from "./host-label";
import { ApiError, readJson, requireString } from "./http";
import { pairingKeyHash } from "./pairing";
import { DEFAULT_DAILY_RELAY_LIMIT, DEVICE_REPORT_FRESH_MS, newRelayAnonId, RELAY_DEVICE_LIMIT, relayUsedToday } from "./relay";
import { parseDeviceId } from "./tokens";

/// 中繼配對與發憑證(#75、ADR-0019)。
/// 後台檢查開通與額度後,發 2 分鐘的 ES256 簽名憑證;中繼服務只用公鑰驗簽名,不連 D1。
/// 憑證只放匿名 id(`sub`)、房間 id(`room`)、角色(`role`)、app 的裝置代號(`dev`)與時間,不放 email、會員 id 或登入身分。

export const RELAY_TICKET_LIFETIME_SECONDS = 120;
const ISSUER = "purrdr-backend";
const AUDIENCE = "purrdr-relay";
const HEX_64 = /^[0-9a-f]{64}$/;

/// `relayUrl` 是中繼服務網址(#87),沒設或不合規格時省略,所以是選用欄位(只增不改,舊 app 忽略)。
export type RelayTicket = { ticket: string; expiresAt: string; relayUrl?: string };

function invalid(message: string): ApiError {
  return new ApiError(400, "invalid_request", message);
}

function notEnabled(): ApiError {
  return new ApiError(403, "relay_not_enabled", "Relay Mode isn't enabled for this account.");
}

function pairingInvalid(status: number): ApiError {
  return new ApiError(status, "relay_pairing_invalid", "This relay pairing isn't valid. Set up Relay Mode again.");
}

// MARK: - 配對的建立與撤銷

type PairingRow = { member_id: string; room_id: string; revoked_at: number | null };

/// 註冊中繼配對:app 帶會員存取權杖,body `{ keyHash, name? }`(`keyHash` 是主機上那把金鑰 32 bytes 的 SHA-256)。
/// 只有開通的會員能註冊。房間 id 在第一次註冊時隨機產生,之後重複註冊不變。
export async function registerRelayPairing(env: Env, memberId: string, request: Request): Promise<void> {
  const body = await readJson(request);
  const keyHash = requireString(body, "keyHash");
  if (!HEX_64.test(keyHash)) {
    throw invalid("keyHash must be 64 lowercase hex characters.");
  }
  const name = readLabel(body.name, "name", MAX_HOST_NAME_LENGTH);
  if (!(await isEnabled(env, memberId))) {
    throw notEnabled();
  }

  // 先插入(已存在就不動),再讀回來判斷歸屬:同時到的兩個請求不會撞到唯一限制而回 500。
  await env.DB.prepare(
    `INSERT INTO relay_pairings (id, member_id, key_hash, room_id, host_name, created_at) VALUES (?, ?, ?, ?, ?, ?)
     ON CONFLICT (key_hash) DO NOTHING`,
  )
    .bind(crypto.randomUUID(), memberId, keyHash, randomHex(16), name ?? null, Date.now())
    .run();
  const row = await env.DB.prepare("SELECT member_id, room_id, revoked_at FROM relay_pairings WHERE key_hash = ?").bind(keyHash).first<PairingRow>();
  if (row === null || row.member_id !== memberId) {
    throw new ApiError(409, "relay_pairing_in_use", "This pairing key belongs to another member.");
  }
  if (row.revoked_at !== null) {
    throw new ApiError(409, "relay_pairing_revoked", "This pairing key was revoked. Create a new one.");
  }
  if (name !== undefined) {
    await env.DB.prepare("UPDATE relay_pairings SET host_name = ? WHERE key_hash = ? AND member_id = ?").bind(name, keyHash, memberId).run();
  }
}

/// 撤銷自己的中繼配對(冪等;不是自己的、不存在都當成功,不洩漏別人的配對存在與否)。撤銷後那把金鑰不能再註冊回來。
export async function revokeRelayPairing(env: Env, memberId: string, keyHash: string): Promise<void> {
  await env.DB.prepare("UPDATE relay_pairings SET revoked_at = ? WHERE key_hash = ? AND member_id = ? AND revoked_at IS NULL")
    .bind(Date.now(), keyHash, memberId)
    .run();
}

// MARK: - 發憑證

/// 主機服務領憑證:body `{ key }`(那把金鑰 64 位小寫 hex)。金鑰不認得或已撤銷回 401 `relay_pairing_invalid`。
export async function issueHostTicket(env: Env, request: Request): Promise<RelayTicket> {
  const key = requireString(await readJson(request), "key");
  if (!HEX_64.test(key)) {
    throw invalid("key must be 64 lowercase hex characters.");
  }
  const row = await env.DB.prepare("SELECT member_id, room_id, revoked_at FROM relay_pairings WHERE key_hash = ?")
    .bind(await pairingKeyHash(key))
    .first<PairingRow>();
  if (row === null || row.revoked_at !== null) {
    throw pairingInvalid(401);
  }
  const now = Date.now();
  const anonId = await requireAllowed(env, row.member_id, now);
  return signTicket(env, { role: "host", room: row.room_id }, anonId, now);
}

/// app 領憑證:body `{ keyHash, deviceId }`(`deviceId` 是推播裝置 id,要是自己的、沒撤銷的裝置)。
export async function issueAppTicket(env: Env, memberId: string, request: Request): Promise<RelayTicket> {
  const body = await readJson(request);
  const keyHash = requireString(body, "keyHash");
  if (!HEX_64.test(keyHash)) {
    throw invalid("keyHash must be 64 lowercase hex characters.");
  }
  const deviceId = parseDeviceId(body.deviceId);
  if (deviceId === undefined) {
    throw invalid("Missing field: deviceId.");
  }
  const row = await env.DB.prepare("SELECT member_id, room_id, revoked_at FROM relay_pairings WHERE key_hash = ? AND member_id = ?")
    .bind(keyHash, memberId)
    .first<PairingRow>();
  if (row === null || row.revoked_at !== null) {
    throw pairingInvalid(404);
  }
  const device = await env.DB.prepare("SELECT 1 AS found FROM devices WHERE id = ? AND member_id = ? AND revoked_at IS NULL")
    .bind(deviceId, memberId)
    .first();
  if (device === null) {
    throw new ApiError(404, "device_not_found", "This device isn't registered to your account.");
  }
  const now = Date.now();
  const anonId = await requireAllowed(env, memberId, now);

  const code = await deviceCode(env, deviceId, row.room_id);
  const others = await env.DB.prepare("SELECT COUNT(*) AS count FROM relay_room_devices WHERE room_id = ? AND reported_at >= ? AND device_code != ?")
    .bind(row.room_id, now - DEVICE_REPORT_FRESH_MS, code)
    .first<{ count: number }>();
  if ((others?.count ?? 0) >= RELAY_DEVICE_LIMIT) {
    throw new ApiError(409, "relay_device_limit", `This host already has ${RELAY_DEVICE_LIMIT} devices connected.`);
  }
  return signTicket(env, { role: "app", room: row.room_id, dev: code }, anonId, now);
}

async function isEnabled(env: Env, memberId: string): Promise<boolean> {
  const row = await env.DB.prepare("SELECT relay_mode FROM members WHERE id = ?").bind(memberId).first<{ relay_mode: number }>();
  return row?.relay_mode === 1;
}

/// 發憑證前的檢查:會員要已開通、今日用量未達上限。回傳會員的匿名 id(舊資料沒有就補一個)。
async function requireAllowed(env: Env, memberId: string, now: number): Promise<string> {
  const row = await env.DB.prepare("SELECT relay_mode, daily_relay_limit, relay_anon_id FROM members WHERE id = ?")
    .bind(memberId)
    .first<{ relay_mode: number; daily_relay_limit: number | null; relay_anon_id: string | null }>();
  if (row?.relay_mode !== 1) {
    throw notEnabled();
  }
  const limit = row.daily_relay_limit ?? DEFAULT_DAILY_RELAY_LIMIT;
  if ((await relayUsedToday(env, memberId, now)) >= limit) {
    const retryAfter = Math.max(1, Math.ceil((nextUtcMidnight(now) - now) / 1000));
    throw new ApiError(429, "relay_quota_exhausted", "Today's Relay Mode quota is used up. It resets at 00:00 UTC.", { "retry-after": `${retryAfter}` });
  }
  if (row.relay_anon_id !== null) {
    return row.relay_anon_id;
  }
  // 理論上每個會員都有(migration 補值、createMember 產生);保險起見補一個,同時到的請求以先寫入的為準。
  await env.DB.prepare("UPDATE members SET relay_anon_id = ? WHERE id = ? AND relay_anon_id IS NULL").bind(newRelayAnonId(), memberId).run();
  const filled = await env.DB.prepare("SELECT relay_anon_id FROM members WHERE id = ?").bind(memberId).first<{ relay_anon_id: string }>();
  return filled!.relay_anon_id;
}

async function signTicket(
  env: Env,
  claims: { role: "host" | "app"; room: string; dev?: string },
  anonId: string,
  now: number,
): Promise<RelayTicket> {
  if (!env.RELAY_TICKET_PRIVATE_KEY) {
    throw new ApiError(503, "relay_unavailable", "Relay Mode isn't available right now.");
  }
  const issuedAt = Math.floor(now / 1000);
  const expiresAt = issuedAt + RELAY_TICKET_LIFETIME_SECONDS;
  const privateKey = await importPKCS8(env.RELAY_TICKET_PRIVATE_KEY, "ES256", { extractable: true });
  const ticket = await new SignJWT({ ...claims })
    .setProtectedHeader({ alg: "ES256", kid: await keyId(await publicJwkOf(privateKey)) })
    .setIssuer(ISSUER)
    .setAudience(AUDIENCE)
    .setSubject(anonId)
    .setIssuedAt(issuedAt)
    .setExpirationTime(expiresAt)
    .sign(privateKey);
  const relayUrl = relayServiceUrl(env);
  return { ticket, expiresAt: new Date(expiresAt * 1000).toISOString(), ...(relayUrl === null ? {} : { relayUrl }) };
}

/// `kid` 是公鑰的 RFC 7638 指紋,不必另外設定,簽章與清單永遠一致。
async function keyId(publicJwk: JWK): Promise<string> {
  return calculateJwkThumbprint(publicJwk, "sha256");
}

async function publicJwkOf(privateKey: CryptoKey): Promise<JWK> {
  const { kty, crv, x, y } = await exportJWK(privateKey);
  return { kty, crv, x, y };
}

/// 公開的公鑰清單(JWKS):目前簽章金鑰加上 `RELAY_TICKET_PREVIOUS_PUBLIC_KEYS`(SPKI PEM 的 JSON 陣列)裡換金鑰前的舊公鑰,
/// 換金鑰期間新舊憑證都能驗。沒設簽章金鑰時回 503。
export async function relayJwks(env: Env): Promise<{ keys: JWK[] }> {
  if (!env.RELAY_TICKET_PRIVATE_KEY) {
    throw new ApiError(503, "relay_unavailable", "Relay Mode isn't available right now.");
  }
  const publicJwks = [await publicJwkOf(await importPKCS8(env.RELAY_TICKET_PRIVATE_KEY, "ES256", { extractable: true }))];
  for (const pem of previousPublicKeys(env)) {
    const { kty, crv, x, y } = await exportJWK(await importSPKI(pem, "ES256", { extractable: true }));
    publicJwks.push({ kty, crv, x, y });
  }
  const keys: JWK[] = [];
  for (const publicJwk of publicJwks) {
    const kid = await keyId(publicJwk);
    if (!keys.some((key) => key.kid === kid)) {
      keys.push({ ...publicJwk, kid, alg: "ES256", use: "sig" });
    }
  }
  return { keys };
}

function previousPublicKeys(env: Env): string[] {
  if (!env.RELAY_TICKET_PREVIOUS_PUBLIC_KEYS) {
    return [];
  }
  try {
    const parsed: unknown = JSON.parse(env.RELAY_TICKET_PREVIOUS_PUBLIC_KEYS);
    return Array.isArray(parsed) ? parsed.filter((pem): pem is string => typeof pem === "string") : [];
  } catch {
    return [];
  }
}

/// 環境設定 `RELAY_URL` 轉成給 app 與主機服務的中繼網址:只收 `wss://` 加網域(可帶連接埠),
/// 中繼服務的連線路徑是 `/`,所以帶路徑(`/` 以外)、query、fragment 或帳密都視為不合規格,一律回 null(省略欄位,不外洩壞值)。
export function relayServiceUrl(env: Env): string | null {
  const raw = env.RELAY_URL?.trim();
  if (!raw || raw.includes("?") || raw.includes("#")) {
    return null;
  }
  let url: URL;
  try {
    url = new URL(raw);
  } catch {
    return null;
  }
  if (url.protocol !== "wss:" || url.username !== "" || url.password !== "" || url.pathname !== "/" || url.host === "") {
    return null;
  }
  return `wss://${url.host}`;
}

/// app 的裝置代號:HMAC-SHA256(金鑰由 `ACCESS_TOKEN_SECRET` 以 HKDF 加獨立標籤導出,訊息是 `裝置 id + 房間 id`)。
/// 同一支裝置在同一個房間的代號固定(重連取代自己),在不同房間不同,中繼服務無法跨房間串起同一支裝置,也推不回裝置 id。
async function deviceCode(env: Env, deviceId: string, roomId: string): Promise<string> {
  const root = await crypto.subtle.importKey("raw", new TextEncoder().encode(env.ACCESS_TOKEN_SECRET), "HKDF", false, ["deriveBits"]);
  const bits = await crypto.subtle.deriveBits(
    { name: "HKDF", hash: "SHA-256", salt: new Uint8Array(), info: new TextEncoder().encode("purrdr-relay-device-code-v1") },
    root,
    256,
  );
  const hmacKey = await crypto.subtle.importKey("raw", bits, { name: "HMAC", hash: "SHA-256" }, false, ["sign"]);
  const mac = await crypto.subtle.sign("HMAC", hmacKey, new TextEncoder().encode(`${deviceId}\n${roomId}`));
  return [...new Uint8Array(mac)].map((byte) => byte.toString(16).padStart(2, "0")).join("");
}

function randomHex(bytes: number): string {
  return [...crypto.getRandomValues(new Uint8Array(bytes))].map((byte) => byte.toString(16).padStart(2, "0")).join("");
}
