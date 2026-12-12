import { importJWK, type JWK, type ProtectedHeaderParameters } from "jose";
import { RelayError } from "./errors";

/// 後台公布的公鑰清單(JWKS)快取。依憑證的 `kid` 選金鑰;後台換金鑰時不必重新部署中繼。

const CACHE_TTL_MS = 5 * 60_000;
/// 後台連不上時最多沿用這麼久的舊快取,超過就拒絕,免得已撤下的金鑰一直有效。
const MAX_STALE_MS = 60 * 60_000;
/// 兩次抓取(含失敗)至少隔這麼久:遇到沒看過的 kid 才會提前重抓,亂填 kid 的請求也打不爆後台。
const MIN_REFETCH_INTERVAL_MS = 30_000;
const FETCH_TIMEOUT_MS = 5_000;

let cache: { fetchedAt: number; keys: JWK[] } | undefined;
let lastAttemptAt = 0;

function unavailable(): RelayError {
  return new RelayError(503, "relay_unavailable", "The relay service isn't available right now.");
}

/// 時鐘往回跳(age < 0)也視為過期,避免卡在未來的快取。
function ageOf(fetchedAt: number): number {
  const age = Date.now() - fetchedAt;
  return age < 0 ? Number.POSITIVE_INFINITY : age;
}

async function fetchKeys(backendUrl: string): Promise<JWK[] | null> {
  try {
    const response = await fetch(new URL("/v1/relay/jwks", backendUrl), { signal: AbortSignal.timeout(FETCH_TIMEOUT_MS) });
    if (!response.ok) {
      return null;
    }
    const body = (await response.json()) as { keys?: unknown };
    return Array.isArray(body.keys) ? (body.keys as JWK[]) : null;
  } catch {
    return null;
  }
}

/// 快取過期(或 `force`)才抓;抓不到就沿用沒過期太久的舊快取,否則 503。
async function refresh(backendUrl: string, force: boolean): Promise<void> {
  const usable = cache !== undefined && ageOf(cache.fetchedAt) < MAX_STALE_MS;
  if (usable && !force && ageOf(cache!.fetchedAt) < CACHE_TTL_MS) {
    return;
  }
  if (usable && ageOf(lastAttemptAt) < MIN_REFETCH_INTERVAL_MS) {
    return;
  }
  lastAttemptAt = Date.now();
  const keys = await fetchKeys(backendUrl);
  if (keys !== null) {
    cache = { fetchedAt: Date.now(), keys };
  } else if (!usable) {
    throw unavailable();
  }
}

/// 回傳 `kid` 對應的驗簽公鑰;清單裡沒有時回 null。後台連不上時沿用舊快取,連舊快取都沒有就 503。
export async function keyForTicket(backendUrl: string, header: ProtectedHeaderParameters): Promise<CryptoKey | null> {
  if (typeof header.kid !== "string") {
    return null;
  }
  await refresh(backendUrl, false);
  let found = cache!.keys.find((key) => key.kid === header.kid);
  if (found === undefined) {
    await refresh(backendUrl, true);
    found = cache!.keys.find((key) => key.kid === header.kid);
  }
  if (found === undefined) {
    return null;
  }
  try {
    return (await importJWK(found, "ES256")) as CryptoKey;
  } catch {
    return null;
  }
}
