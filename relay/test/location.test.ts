import { env } from "cloudflare:workers";
import { afterEach, describe, expect, it, vi } from "vitest";
import { connect, DEV_1, ticket } from "./helpers";

/// 房間落點:第一次 get() 帶 locationHint "apac-ne",讓新建的房間落在東北亞(東京、大阪、首爾)。
/// 不指定時房間建在第一個連線附近的機房，建好就不會再搬;使用者在台灣，不能讓偶然從別處的第一個連線決定落點。
/// Hint 是 best effort,不是落地保證;Cloudflare 能保證的地區只有 eu、us、fedramp。

afterEach(() => {
  vi.restoreAllMocks();
});

describe("房間落點", () => {
  it("主機與 app 連線取房間時都帶 locationHint apac-ne", async () => {
    const get = vi.spyOn(env.ROOM, "get");

    expect((await connect(await ticket({ role: "host" }))).response.status).toBe(101);
    expect((await connect(await ticket({ role: "app", dev: DEV_1 }))).response.status).toBe(101);

    expect(get).toHaveBeenCalledTimes(2);
    for (const call of get.mock.calls) {
      expect(call[1]).toEqual({ locationHint: "apac-ne" });
    }
  });
});
