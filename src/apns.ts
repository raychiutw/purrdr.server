import { importPKCS8, SignJWT } from "jose";
import { ApiError } from "./http";

/// APNs 傳送(ADR-0004):provider token、送出、拒絕原因;`push.ts` 與 `presence.ts` 共用。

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

export async function apnsReason(response: Response): Promise<string> {
  try {
    const body = (await response.json()) as { reason?: unknown };
    return typeof body.reason === "string" ? body.reason : "";
  } catch {
    return "";
  }
}

/// 送 Live Activity 更新(#54):`apns-push-type: liveactivity`、topic 加 `.push-type.liveactivity`、優先權 5(10 會耗掉每小時額度)。
export type ApnsOptions = { pushType: "liveactivity"; priority: "5" | "10" };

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
/// iat 取整到 45 分，不同 isolate 在同一段簽出的權杖 header 與 payload 相同;ECDSA 簽章本身隨機，由各 isolate 快取。
let cachedProviderToken: { keyId: string; issuedAt: number; token: string } | undefined;
const PROVIDER_TOKEN_WINDOW_SECONDS = 45 * 60;

async function providerToken(env: Env): Promise<string> {
  const issuedAt = Math.floor(Date.now() / 1000 / PROVIDER_TOKEN_WINDOW_SECONDS) * PROVIDER_TOKEN_WINDOW_SECONDS;
  if (cachedProviderToken && cachedProviderToken.keyId === env.APNS_KEY_ID && cachedProviderToken.issuedAt === issuedAt) {
    return cachedProviderToken.token;
  }
  const key = await importPKCS8(env.APNS_PRIVATE_KEY, "ES256");
  const token = await new SignJWT({}).setProtectedHeader({ alg: "ES256", kid: env.APNS_KEY_ID }).setIssuer(env.APPLE_TEAM_ID).setIssuedAt(issuedAt).sign(key);
  cachedProviderToken = { keyId: env.APNS_KEY_ID, issuedAt, token };
  return token;
}
