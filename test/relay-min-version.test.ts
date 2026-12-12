import { env } from "cloudflare:workers";
import { afterEach, describe, expect, it } from "vitest";
import { api, signInWithApple } from "./fakes";

/// 最低中繼版本與「需要更新」標註(purrdr.server#100、ADR-0021):低於最低版本照發憑證,回應帶標註。

let sequence = 0;
const ACCOUNT = "c".repeat(32);
const RELAY_URL = "wss://purrdr-relay.member-c.workers.dev";

async function member() {
  sequence += 1;
  const signIn = await signInWithApple(`apple-min-version-${sequence}`);
  const id = signIn.body.member.id as string;
  const accessToken = signIn.body.accessToken as string;
  const deviceId = `device-min-version-${sequence}`;
  const now = Date.now();
  await env.DB.prepare("INSERT INTO devices (id, member_id, platform, created_at, last_seen_at) VALUES (?, ?, 'ios', ?, ?)")
    .bind(deviceId, id, now, now)
    .run();
  return { id, accessToken, deviceId };
}

type Member = Awaited<ReturnType<typeof member>>;

function bind(me: Member, relayVersion: string) {
  return api("PUT", "/v1/members/me/relay-binding", {
    accessToken: me.accessToken,
    body: { accountId: ACCOUNT, relayUrl: RELAY_URL, relayVersion, deviceId: me.deviceId },
  });
}

async function tickets(me: Member) {
  const key = [...crypto.getRandomValues(new Uint8Array(32))].map((byte) => byte.toString(16).padStart(2, "0")).join("");
  const digest = await crypto.subtle.digest("SHA-256", new Uint8Array(key.match(/../g)!.map((pair) => parseInt(pair, 16))));
  const keyHash = [...new Uint8Array(digest)].map((byte) => byte.toString(16).padStart(2, "0")).join("");
  await api("POST", "/v1/members/me/relay-pairings", { accessToken: me.accessToken, body: { keyHash } });
  const app = await api("POST", "/v1/members/me/relay-tickets", { accessToken: me.accessToken, body: { keyHash, deviceId: me.deviceId } });
  const host = await api("POST", "/v1/relay/host-ticket", { body: { key } });
  return { app, host };
}

async function withMinimum(minimum: string | undefined) {
  env.RELAY_MIN_VERSION = minimum;
}

afterEach(() => {
  env.RELAY_MIN_VERSION = undefined;
});

describe("最低中繼版本", () => {
  it("版本低於最低版本:app 與主機領憑證照發,回應帶需要更新與最低版本;查綁定狀態也看得到", async () => {
    await withMinimum("1.2.0");
    const me = await member();
    const bound = await bind(me, "1.1.9");

    const { app, host } = await tickets(me);
    const queried = await api("GET", "/v1/members/me/relay-binding", { accessToken: me.accessToken });

    expect(bound.body.binding).toMatchObject({ updateRequired: true, minRelayVersion: "1.2.0" });
    for (const response of [app, host]) {
      expect(response.status).toBe(200);
      expect(typeof response.body.ticket).toBe("string");
      expect(response.body).toMatchObject({ relayUrl: RELAY_URL, updateRequired: true, minRelayVersion: "1.2.0" });
    }
    expect(queried.body.binding).toMatchObject({ updateRequired: true, minRelayVersion: "1.2.0" });
  });

  it.each(["1.2.0", "1.10.0", "2.0.0", "v1.2.0", "1.2.0+build5"])("版本 %s 不低於 1.2.0:不帶標註", async (relayVersion) => {
    await withMinimum("1.2.0");
    const me = await member();
    const bound = await bind(me, relayVersion);

    const { app, host } = await tickets(me);

    expect(bound.body.binding.updateRequired).toBe(false);
    expect(bound.body.binding.minRelayVersion).toBe("1.2.0");
    for (const response of [app, host]) {
      expect(response.body).not.toHaveProperty("updateRequired");
      expect(response.body).not.toHaveProperty("minRelayVersion");
    }
  });

  it("比較是語意化版本,不是字串順序:1.9.0 低於 1.10.0;預發行版低於正式版", async () => {
    await withMinimum("1.10.0");
    const me = await member();
    expect((await bind(me, "1.9.0")).body.binding.updateRequired).toBe(true);

    await withMinimum("1.2.0");
    expect((await bind(me, "1.2.0-beta.1")).body.binding.updateRequired).toBe(true);
    expect((await bind(me, "1.2.1-beta.1")).body.binding.updateRequired).toBe(false);
  });

  it("沒設最低版本(或不是合法版本):永遠不帶標註", async () => {
    const me = await member();
    const unset = await bind(me, "0.0.1");
    expect(unset.body.binding).toMatchObject({ updateRequired: false, minRelayVersion: null });

    await withMinimum("");
    expect((await bind(me, "0.0.1")).body.binding.updateRequired).toBe(false);
    await withMinimum("not-a-version");
    expect((await bind(me, "0.0.1")).body.binding.updateRequired).toBe(false);
    expect((await tickets(me)).app.body).not.toHaveProperty("updateRequired");
  });

  it("會員的中繼版本不是合法版本:視為需要更新", async () => {
    await withMinimum("1.0.0");
    const me = await member();

    const bound = await bind(me, "dev-build");

    expect(bound.body.binding.updateRequired).toBe(true);
  });

  it("沒綁定的會員領憑證:不帶標註,也不回 relayUrl", async () => {
    await withMinimum("1.2.0");
    const me = await member();

    const { app } = await tickets(me);

    expect(app.status).toBe(200);
    expect(app.body).not.toHaveProperty("relayUrl");
    expect(app.body).not.toHaveProperty("updateRequired");
  });
});
