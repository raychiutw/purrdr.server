import { env } from "cloudflare:workers";
import { afterEach, describe, expect, it, vi } from "vitest";
import { signProviderToken } from "../src/apns";
import { api, identityProviders, signInWithApple } from "./fakes";

/// APNs 權杖固定 45 分(purrdr.server#53):簽發時間(iat)取整到 45 分，同一段內送出的權杖相同、跨段才換。
/// 從 HTTP 入口驗證，APNs 是 test/fakes.ts 的假端點。

const WINDOW_MS = 45 * 60_000;
const DEVICE_TOKEN = "a1".repeat(32);

afterEach(() => {
  vi.restoreAllMocks();
});

async function registeredKey(): Promise<string> {
  const signIn = await signInWithApple("apple-user-1");
  const key = [...crypto.getRandomValues(new Uint8Array(32))].map((byte) => byte.toString(16).padStart(2, "0")).join("");
  const bytes = new Uint8Array(key.match(/../g)!.map((pair) => parseInt(pair, 16)));
  const digest = new Uint8Array(await crypto.subtle.digest("SHA-256", bytes));
  const keyHash = [...digest].map((byte) => byte.toString(16).padStart(2, "0")).join("");
  await api("POST", "/v1/members/me/push-pairings", {
    accessToken: signIn.body.accessToken as string,
    body: { keyHash, platform: "apns", deviceToken: DEVICE_TOKEN, environment: "production" },
  });
  return key;
}

/// 在指定的時間點送一則推播，回傳假 APNs 收到的 provider token。
async function tokenSentAt(key: string, atMs: number): Promise<string> {
  vi.spyOn(Date, "now").mockReturnValue(atMs);
  const before = identityProviders.apnsCalls.length;
  const sent = await api("POST", "/v1/push", { body: { key, event: "test" } });
  expect(sent.status).toBe(200);
  expect(identityProviders.apnsCalls).toHaveLength(before + 1);
  return identityProviders.apnsCalls[before]!.headers.authorization!.slice("bearer ".length);
}

function issuedAtOf(token: string): number {
  const payload = token.split(".")[1]!.replace(/-/g, "+").replace(/_/g, "/");
  return (JSON.parse(atob(payload)) as { iat: number }).iat;
}

describe("APNs provider token 45 分一段", () => {
  it("iat 取整到 45 分的邊界", async () => {
    const key = await registeredKey();
    const windowStart = (Math.floor(Date.now() / WINDOW_MS) + 1000) * WINDOW_MS;

    const token = await tokenSentAt(key, windowStart + 12 * 60_000 + 34_000);

    expect(issuedAtOf(token)).toBe(windowStart / 1000);
  });

  it("同一段內不論何時送，權杖相同", async () => {
    const key = await registeredKey();
    const windowStart = (Math.floor(Date.now() / WINDOW_MS) + 2000) * WINDOW_MS;

    const early = await tokenSentAt(key, windowStart + 1_000);
    const late = await tokenSentAt(key, windowStart + WINDOW_MS - 1_000);

    expect(late).toBe(early);
  });

  it("跨到下一段就換新權杖，iat 是下一段的起點", async () => {
    const key = await registeredKey();
    const windowStart = (Math.floor(Date.now() / WINDOW_MS) + 3000) * WINDOW_MS;

    const current = await tokenSentAt(key, windowStart + WINDOW_MS - 1_000);
    const next = await tokenSentAt(key, windowStart + WINDOW_MS + 1_000);

    expect(next).not.toBe(current);
    expect(issuedAtOf(next)).toBe((windowStart + WINDOW_MS) / 1000);
  });

  it("換新權杖仍是 Apple 驗得過的簽章", async () => {
    const key = await registeredKey();
    const windowStart = (Math.floor(Date.now() / WINDOW_MS) + 4000) * WINDOW_MS;

    await tokenSentAt(key, windowStart);
    await tokenSentAt(key, windowStart + WINDOW_MS);

    expect(identityProviders.apnsCalls.every((call) => call.providerTokenValid)).toBe(true);
  });
});

describe("APNs provider token 決定性簽章", () => {
  it("同一段簽兩次(模擬不同 isolate),整個 JWT 位元組相同", async () => {
    const first = await signProviderToken(env, 1_800_000_000);
    const second = await signProviderToken(env, 1_800_000_000);

    expect(second).toBe(first);
  });

  it("跨段的權杖不同", async () => {
    const current = await signProviderToken(env, 1_800_000_000);
    const next = await signProviderToken(env, 1_800_000_000 + 45 * 60);

    expect(next).not.toBe(current);
  });
});
