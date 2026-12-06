import { describe, expect, it } from "vitest";
import { bytes, connect, DEV_1, DEV_2, DEV_3, DEV_4, openApp, openHost, OTHER_ROOM, split, ticket, toApp } from "./helpers";

/// 房間行為(purrdr.server#77、ADR-0018、ADR-0019):主機單連線、app 最多 3 條、連線 id 與通知、轉送與丟棄。
/// 從 HTTP 入口開 WebSocket 驗證。

describe("主機連線", () => {
  it("新的主機連線取代舊的:舊的以 4000 關閉,新的可用", async () => {
    const first = await openHost();
    const second = await openHost();
    const app = await openApp();

    expect((await first.waitClosed()).code).toBe(4000);
    expect(second.closed).toBeNull();
    await app.control({ type: "peer", state: "up" });
    await second.control({ type: "app", state: "up" });
  });
});

describe("app 連線", () => {
  it("同一個裝置代號重連取代自己上一條:舊的以 4000 關閉,不占額度", async () => {
    const host = await openHost();
    const first = await openApp({ dev: DEV_1 });
    const second = await openApp({ dev: DEV_1 });

    expect((await first.waitClosed()).code).toBe(4000);
    expect(second.closed).toBeNull();
    // 主機看到舊的離開、新的上來。
    const downs = await host.until(() => (host.controls().filter((c) => c.type === "app" && c.state === "down").length === 1 ? true : null), "old app down");
    expect(downs).toBe(true);
    const ups = host.controls().filter((c) => c.type === "app" && c.state === "up");
    expect(ups).toHaveLength(2);
    expect(ups[0]!.id).not.toBe(ups[1]!.id);
    expect(host.controls().find((c) => c.state === "down")!.id).toBe(ups[0]!.id);
  });

  it("最多 3 個裝置,第 4 個被拒 409 relay_device_limit;有人離開後可再連", async () => {
    const one = await openApp({ dev: DEV_1 });
    await openApp({ dev: DEV_2 });
    await openApp({ dev: DEV_3 });

    const fourth = await connect(await ticket({ role: "app", dev: DEV_4 }));
    expect(fourth.client).toBeNull();
    expect(fourth.response.status).toBe(409);
    expect(((await fourth.response.json()) as { error: { code: string } }).error.code).toBe("relay_device_limit");

    one.ws.close(1000, "bye");
    await one.waitClosed();
    const retry = await connect(await ticket({ role: "app", dev: DEV_4 }));
    expect(retry.response.status).toBe(101);
  });

  it("已滿 3 個時,既有裝置重連仍可取代自己", async () => {
    await openApp({ dev: DEV_1 });
    await openApp({ dev: DEV_2 });
    await openApp({ dev: DEV_3 });

    const again = await connect(await ticket({ role: "app", dev: DEV_2 }));

    expect(again.response.status).toBe(101);
  });

  it("不同房間互不影響:另一個房間還能連 3 個", async () => {
    await openApp({ dev: DEV_1 });
    await openApp({ dev: DEV_2 });
    await openApp({ dev: DEV_3 });

    const other = await connect(await ticket({ role: "app", dev: DEV_4, room: OTHER_ROOM }));

    expect(other.response.status).toBe(101);
  });
});

describe("上線與離線通知", () => {
  it("主機不在線時 app 連上,收到 peer down;主機之後連上,app 收到 peer up", async () => {
    const app = await openApp();
    await app.control({ type: "peer", state: "down" });

    await openHost();

    await app.control({ type: "peer", state: "up" });
  });

  it("主機在線時 app 連上:app 收到 peer up,主機收到帶連線 id 的 app up", async () => {
    const host = await openHost();
    const app = await openApp();

    await app.control({ type: "peer", state: "up" });
    const up = await host.control({ type: "app", state: "up" });
    expect(up.id).toMatch(/^[0-9a-f]{32}$/);
  });

  it("主機後來才連上時,先收到目前所有在線 app 的 up", async () => {
    await openApp({ dev: DEV_1 });
    await openApp({ dev: DEV_2 });

    const host = await openHost();

    await host.until(() => (host.controls().filter((c) => c.type === "app" && c.state === "up").length === 2 ? true : null), "two app ups");
    const ids = host.controls().map((c) => c.id);
    expect(new Set(ids).size).toBe(2);
  });

  it("app 離開:主機收到同一個 id 的 app down", async () => {
    const host = await openHost();
    const app = await openApp();
    const up = await host.control({ type: "app", state: "up" });

    app.ws.close(1000, "bye");

    await host.control({ type: "app", state: "down", id: up.id });
  });

  it("主機離開:所有 app 收到 peer down", async () => {
    const host = await openHost();
    const one = await openApp({ dev: DEV_1 });
    const two = await openApp({ dev: DEV_2 });
    await one.control({ type: "peer", state: "up" });

    host.ws.close(1000, "bye");

    await one.control({ type: "peer", state: "down" });
    await two.control({ type: "peer", state: "down" });
  });

  it("主機被新連線取代時,app 不會收到 down(對 app 來說主機一直在線)", async () => {
    await openHost();
    const app = await openApp();
    await app.control({ type: "peer", state: "up" });
    await openHost();

    await app.quiet(100);

    expect(app.controls().some((c) => c.type === "peer" && c.state === "down")).toBe(false);
  });
});

describe("轉送", () => {
  it("app → 主機:主機收到前面接著連線 id 的原始位元組", async () => {
    const host = await openHost();
    const app = await openApp();
    const up = await host.control({ type: "app", state: "up" });

    app.send(bytes(1, 2, 3));

    const frame = await host.until(() => host.frames.find((f) => typeof f !== "string"), "binary frame");
    expect(split(frame)).toEqual({ id: up.id, payload: [1, 2, 3] });
  });

  it("主機 → app:依前綴的連線 id 轉給對的那一條,拿掉前綴,其他 app 收不到", async () => {
    const host = await openHost();
    const one = await openApp({ dev: DEV_1 });
    const two = await openApp({ dev: DEV_2 });
    const ups = (await host.until(() => (host.controls().length === 2 ? host.controls() : null), "two ups")) as { id: string }[];
    // 找出哪個 id 是 two:讓 two 先送一則,主機看前綴。
    two.send(bytes(9));
    const probe = await host.until(() => host.frames.find((f) => typeof f !== "string"), "probe");
    const twoId = split(probe).id;
    expect(ups.map((u) => u.id)).toContain(twoId);

    host.send(toApp(twoId, bytes(7, 8)));

    const received = await two.until(() => two.frames.find((f) => typeof f !== "string"), "payload for two");
    expect([...new Uint8Array(received as ArrayBuffer)]).toEqual([7, 8]);
    await one.quiet(80);
    expect(one.frames.some((f) => typeof f !== "string")).toBe(false);
  });

  it("主機不在線時 app 送的訊息被丟棄並回報 host_offline,主機之後連上也收不到(不暫存)", async () => {
    const app = await openApp();
    await app.control({ type: "peer", state: "down" });

    app.send(bytes(1, 2, 3));
    await app.control({ type: "dropped", reason: "host_offline" });

    const host = await openHost();
    await host.quiet(100);
    expect(host.frames.some((f) => typeof f !== "string")).toBe(false);
  });

  it("主機送給不在線的 app(已離開的 id)被丟棄並回報 app_offline 與該 id", async () => {
    const host = await openHost();
    const app = await openApp();
    const up = await host.control({ type: "app", state: "up" });
    app.ws.close(1000, "bye");
    await host.control({ type: "app", state: "down", id: up.id });

    host.send(toApp(up.id as string, bytes(5)));

    await host.control({ type: "dropped", reason: "app_offline", id: up.id });
  });

  it("文字訊息(資料必須是二進位)與短於連線 id 的主機訊息:以 1003 關閉", async () => {
    const host = await openHost();
    const app = await openApp();
    await host.control({ type: "app", state: "up" });

    app.send("hello");
    expect((await app.waitClosed()).code).toBe(1003);

    host.send(bytes(1, 2, 3));
    expect((await host.waitClosed()).code).toBe(1003);
  });

  it("協定 ping(文字 \"ping\")自動回 pong,不當成資料轉給對方", async () => {
    const host = await openHost();
    const app = await openApp();
    await host.control({ type: "app", state: "up" });

    app.send("ping");

    await app.until(() => app.frames.includes("pong") || null, "pong");
    await host.quiet(80);
    expect(host.frames.filter((f) => typeof f !== "string")).toHaveLength(0);
    expect(app.closed).toBeNull();
  });
});
