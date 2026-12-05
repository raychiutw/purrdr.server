import { afterEach, describe, expect, it, vi } from "vitest";
import { api, identityProviders } from "./fakes";
import { member, pairingKey, push, register } from "./push-kinds-support";

/// Antigravity 與模型群組(purrdr.server#56、purrdr.host#ADR-0023):去重鍵加選填的群組,沒帶群組的行為不變。

afterEach(() => {
  vi.restoreAllMocks();
});

const RESETS_AT = 1_900_000_000;
const usage = (key: string, extra: Record<string, unknown> = {}) => ({ key, status: "usage", agent: "agy", threshold: 80, resetsAt: RESETS_AT, ...extra });

async function pairedKey(): Promise<string> {
  const me = await member();
  const key = pairingKey();
  expect((await register(me.accessToken, key, { kinds: ["usage_alert"] })).status).toBe(201);
  return key;
}

describe("Antigravity 與模型群組", () => {
  it("接受 agy:顯示名 Antigravity、payload 帶 agent", async () => {
    const key = await pairedKey();

    const sent = await push(usage(key));

    expect(sent.body.delivered).toBe(true);
    const payload = identityProviders.apnsCalls[0]!.payload;
    expect(payload.agent).toBe("agy");
    expect(payload.aps.alert["loc-args"]).toEqual(["Antigravity", "80"]);
  });

  it("未知 Agent 仍拒絕", async () => {
    const key = await pairedKey();

    expect((await push(usage(key, { agent: "gemini" }))).status).toBe(400);
  });

  it("同一週期同一門檻、不同模型群組各算一則;同群組只送一次", async () => {
    const key = await pairedKey();

    const results = [
      await push(usage(key, { group: "gemini" })),
      await push(usage(key, { group: "third-party" })),
      await push(usage(key, { group: "gemini" })),
      await push(usage(key, { group: "third-party" })),
    ];

    expect(results.map((result) => result.body.delivered)).toEqual([true, true, false, false]);
    expect(identityProviders.apnsCalls).toHaveLength(2);
    expect(identityProviders.apnsCalls[0]!.payload.group).toBe("gemini");
  });

  it("沒帶群組與帶群組各自去重、互不影響;沒帶群組的 payload 不含 group", async () => {
    const key = await pairedKey();

    const ungrouped = await push(usage(key));
    const grouped = await push(usage(key, { group: "gemini" }));
    const ungroupedAgain = await push(usage(key));

    expect([ungrouped.body.delivered, grouped.body.delivered, ungroupedAgain.body.delivered]).toEqual([true, true, false]);
    expect(identityProviders.apnsCalls[0]!.payload.group).toBeUndefined();
  });

  it("帶群組的 APNs 失敗釋放登記,重送可以再試", async () => {
    const key = await pairedKey();
    identityProviders.apnsReplies.push({ status: 500, reason: "InternalServerError" });

    const failed = await push(usage(key, { group: "gemini" }));
    const retried = await push(usage(key, { group: "gemini" }));

    expect(failed.status).toBe(502);
    expect(retried.body.delivered).toBe(true);
  });

  it("種類說明涵蓋 Antigravity 且仍提到 Codex", async () => {
    const me = await member();
    const response = await api("GET", "/v1/push-kinds", { accessToken: me.accessToken });
    const kind = response.body.kinds.find((item: { code: string }) => item.code === "usage_alert");

    expect(kind.description.en).toContain("Antigravity");
    expect(kind.description.en).toContain("Codex");
    expect(kind.description["zh-Hant"]).toContain("Antigravity");
  });

  const invalidGroups: [string, unknown][] = [
    ["群組不是字串", 1],
    ["群組是空字串", ""],
    ["群組太長", "a".repeat(33)],
    ["群組含空白", "gem ini"],
  ];
  for (const [name, group] of invalidGroups) {
    it(`${name} → 400`, async () => {
      const key = await pairedKey();

      const response = await push(usage(key, { group }));

      expect(response.status).toBe(400);
      expect(identityProviders.apnsCalls).toHaveLength(0);
    });
  }
});
