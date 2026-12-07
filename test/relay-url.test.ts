import { env } from "cloudflare:workers";
import { afterEach, describe, expect, it } from "vitest";
import { api, signInWithApple } from "./fakes";

/// 中繼憑證回應的 `relayUrl`(purrdr.server#87):app 與主機服務由後台取得中繼服務網址。
/// 網址來自環境設定 `RELAY_URL`;沒設、空字串或不合規格就省略欄位,既有欄位不變。

let sequence = 0;
const original = (env as { RELAY_URL?: string }).RELAY_URL;

afterEach(() => {
  (env as { RELAY_URL?: string }).RELAY_URL = original;
});

function setRelayUrl(value: string | undefined) {
  (env as { RELAY_URL?: string }).RELAY_URL = value;
}

async function setup() {
  sequence += 1;
  const device = `device-url-${sequence}`;
  const signIn = await signInWithApple(`apple-relay-url-${sequence}`);
  const accessToken = signIn.body.accessToken as string;
  const memberId = signIn.body.member.id as string;
  await env.DB.prepare("UPDATE members SET relay_mode = 1 WHERE id = ?").bind(memberId).run();
  const now = Date.now();
  await env.DB.prepare("INSERT INTO devices (id, member_id, platform, created_at, last_seen_at) VALUES (?, ?, 'ios', ?, ?)")
    .bind(device, memberId, now, now)
    .run();
  const key = [...crypto.getRandomValues(new Uint8Array(32))].map((byte) => byte.toString(16).padStart(2, "0")).join("");
  const digest = await crypto.subtle.digest("SHA-256", new Uint8Array(key.match(/../g)!.map((pair) => parseInt(pair, 16))));
  const keyHash = [...new Uint8Array(digest)].map((byte) => byte.toString(16).padStart(2, "0")).join("");
  const registered = await api("POST", "/v1/members/me/relay-pairings", { accessToken, body: { keyHash } });
  expect(registered.status).toBe(201);
  return { accessToken, key, keyHash, device };
}

async function tickets() {
  const { accessToken, key, keyHash, device } = await setup();
  const app = await api("POST", "/v1/members/me/relay-tickets", { accessToken, body: { keyHash, deviceId: device } });
  const host = await api("POST", "/v1/relay/host-ticket", { body: { key } });
  expect(app.status).toBe(200);
  expect(host.status).toBe(200);
  return { app: app.body, host: host.body };
}

describe("中繼憑證回應的 relayUrl", () => {
  it("設了 RELAY_URL:app 與主機服務的回應都帶相同的 relayUrl,ticket 與 expiresAt 不變", async () => {
    setRelayUrl("wss://purrdr-relay.example.workers.dev");

    const { app, host } = await tickets();

    expect(app.relayUrl).toBe("wss://purrdr-relay.example.workers.dev");
    expect(host.relayUrl).toBe("wss://purrdr-relay.example.workers.dev");
    expect(typeof app.ticket).toBe("string");
    expect(typeof app.expiresAt).toBe("string");
    expect(typeof host.ticket).toBe("string");
    expect(typeof host.expiresAt).toBe("string");
  });

  it("網址尾端只有一個斜線時照原樣視為根路徑,回傳不帶路徑的網域", async () => {
    setRelayUrl("wss://purrdr-relay-stage.example.workers.dev/");

    const { app, host } = await tickets();

    expect(app.relayUrl).toBe("wss://purrdr-relay-stage.example.workers.dev");
    expect(host.relayUrl).toBe("wss://purrdr-relay-stage.example.workers.dev");
  });

  it("沒設或空字串:省略 relayUrl 欄位(不是 null)", async () => {
    setRelayUrl(undefined);
    const unset = await tickets();
    setRelayUrl("");
    const empty = await tickets();

    for (const body of [unset.app, unset.host, empty.app, empty.host]) {
      expect("relayUrl" in body).toBe(false);
      expect(Object.keys(body).sort()).toEqual(["expiresAt", "ticket"]);
    }
  });

  it.each([
    ["不是 wss", "https://purrdr-relay.example.workers.dev"],
    ["ws 明文", "ws://purrdr-relay.example.workers.dev"],
    ["帶路徑", "wss://purrdr-relay.example.workers.dev/v1/connect"],
    ["帶 query", "wss://purrdr-relay.example.workers.dev/?x=1"],
    ["帶 fragment", "wss://purrdr-relay.example.workers.dev/#x"],
    ["帶帳密", "wss://user:pass@purrdr-relay.example.workers.dev"],
    ["不是網址", "purrdr-relay.example.workers.dev"],
    ["REPLACE_ME", "REPLACE_ME"],
  ])("不合規格(%s):省略欄位", async (_name, value) => {
    setRelayUrl(value);

    const { app, host } = await tickets();

    expect("relayUrl" in app).toBe(false);
    expect("relayUrl" in host).toBe(false);
  });
});
