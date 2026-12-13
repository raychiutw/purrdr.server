import { env } from "cloudflare:workers";
import { afterEach, describe, expect, it, vi } from "vitest";
import { APP_KEY_1, connectApp, startRoom } from "./helpers";

/// 房間建在第一次 get() 附近的機房且不再搬;帶 locationHint "apac-ne" 讓新房間落在東北亞(best effort)。

afterEach(() => {
  vi.restoreAllMocks();
});

describe("房間落點", () => {
  it("主機與 app 連線取房間時都帶 locationHint apac-ne", async () => {
    const get = vi.spyOn(env.ROOM, "get");

    await startRoom();
    expect((await connectApp(APP_KEY_1)).response.status).toBe(101);

    expect(get).toHaveBeenCalledTimes(2);
    for (const call of get.mock.calls) {
      expect(call[1]).toEqual({ locationHint: "apac-ne" });
    }
  });
});
