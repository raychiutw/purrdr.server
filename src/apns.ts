import { p256 } from "@noble/curves/nist.js";
import { base64url, importPKCS8 } from "jose";
import { ApiError } from "./http";

/// APNs 傳送(purrdr.ios#ADR-0004):provider token、送出、拒絕原因;`push.ts` 與 `presence.ts` 共用。

const APNS_ORIGINS = { production: "https://api.push.apple.com", sandbox: "https://api.sandbox.push.apple.com" } as const;
/// APNs 表示「這個 token 不能再用」的回應：刪掉配對，讓外掛與 app 知道要重新配對。
export const DEAD_TOKEN_REASONS = new Set(["BadDeviceToken", "DeviceTokenNotForTopic", "Unregistered"]);

export type ApnsEnvironment = keyof typeof APNS_ORIGINS;
/// 送 APNs 需要的目的地:裝置權杖與環境。
export type ApnsTarget = { device_token: string; environment: ApnsEnvironment };

/// 副標題 = 這組配對的電腦名稱;沒有名稱(舊配對)不帶,由 app 的 Notification Service Extension 補。
export function subtitleOf(hostName: string | null): { subtitle?: string } {
  return hostName === null ? {} : { subtitle: hostName };
}

/// APNs 拒絕的結果;`tokenDead` 表示這個權杖不能再用(410 或 `DEAD_TOKEN_REASONS`)。
export type ApnsRefusal = { status: number; reason: string; tokenDead: boolean };

/// 讀 APNs 非 2xx 回應,權杖失效時執行 `deadTokenCleanup`(刪掉對應的配對或權杖)。失效權杖的判斷與清除只寫在這裡。
export async function readApnsRefusal(response: Response, deadTokenCleanup: D1PreparedStatement): Promise<ApnsRefusal> {
  const reason = await apnsReason(response);
  const tokenDead = response.status === 410 || DEAD_TOKEN_REASONS.has(reason);
  if (tokenDead) {
    await deadTokenCleanup.run();
  }
  return { status: response.status, reason, tokenDead };
}

async function apnsReason(response: Response): Promise<string> {
  try {
    const body = (await response.json()) as { reason?: unknown };
    return typeof body.reason === "string" ? body.reason : "";
  } catch {
    return "";
  }
}

/// 送 Live Activity 更新(#54):`apns-push-type: liveactivity`、topic 加 `.push-type.liveactivity`、優先權 5(10 會耗掉每小時額度)。
export type ApnsPriority = "5" | "10";
export type ApnsOptions = { pushType: "liveactivity"; priority: ApnsPriority };

export async function deliverToApns(env: Env, target: ApnsTarget, payload: Record<string, unknown>, options?: ApnsOptions): Promise<Response> {
  const liveActivity = options?.pushType === "liveactivity";
  try {
    return await fetch(`${APNS_ORIGINS[target.environment]}/3/device/${target.device_token}`, {
      method: "POST",
      headers: {
        authorization: `bearer ${await providerToken(env)}`,
        "apns-topic": liveActivity ? `${env.APPLE_CLIENT_ID}.push-type.liveactivity` : env.APPLE_CLIENT_ID,
        "apns-push-type": liveActivity ? "liveactivity" : "alert",
        "apns-priority": options?.priority ?? "10",
        "apns-expiration": String(Math.floor(Date.now() / 1000) + 3600),
        "content-type": "application/json",
      },
      body: JSON.stringify(payload),
    });
  } catch {
    throw new ApiError(502, "apns_failed", "Couldn't reach Apple Push Notification service.");
  }
}

/// APNs provider token(ES256 JWT):Apple 要求 20～60 分鐘內重用同一個，太常換會被拒(TooManyProviderTokenUpdates)。
/// iat 取整到 45 分，簽章是決定性的(`signProviderToken`),不同 isolate 在同一段得到同一個權杖。
let cachedProviderToken: { keyId: string; issuedAt: number; token: string } | undefined;
const PROVIDER_TOKEN_WINDOW_SECONDS = 45 * 60;

async function providerToken(env: Env): Promise<string> {
  const issuedAt = Math.floor(Date.now() / 1000 / PROVIDER_TOKEN_WINDOW_SECONDS) * PROVIDER_TOKEN_WINDOW_SECONDS;
  if (cachedProviderToken && cachedProviderToken.keyId === env.APNS_KEY_ID && cachedProviderToken.issuedAt === issuedAt) {
    return cachedProviderToken.token;
  }
  const token = await signProviderToken(env, issuedAt);
  cachedProviderToken = { keyId: env.APNS_KEY_ID, issuedAt, token };
  return token;
}

/// 簽一個 provider token(不經快取);用 RFC 6979 決定性 ECDSA,同一段簽出的位元組相同。
export async function signProviderToken(env: Env, issuedAt: number): Promise<string> {
  const privateKey = await importPKCS8(env.APNS_PRIVATE_KEY, "ES256", { extractable: true });
  const { d } = (await crypto.subtle.exportKey("jwk", privateKey)) as JsonWebKey;
  const header = base64url.encode(JSON.stringify({ alg: "ES256", kid: env.APNS_KEY_ID }));
  const claims = base64url.encode(JSON.stringify({ iss: env.APPLE_TEAM_ID, iat: issuedAt }));
  const signingInput = `${header}.${claims}`;
  const signature = p256.sign(new TextEncoder().encode(signingInput), base64url.decode(d!));
  return `${signingInput}.${base64url.encode(signature)}`;
}
