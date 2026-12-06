import { DurableObject } from "cloudflare:workers";
import { errorResponse, RelayError } from "./errors";

/// 一台主機一個房間(purrdr.server#77、ADR-0018、ADR-0019):Hibernation API、SQLite-backed。
/// - 主機單連線(新的取代舊的);app 最多 3 條,同一個裝置代號重連取代自己。
/// - 每條 app 連線有不透明的連線 id;app → 主機的資料前面接 16 位元組的連線 id,主機 → app 同樣用前綴指定對象。
/// - 不暫存:對方不在線就丟棄並回報。協定 ping 由執行環境自動回 pong,不喚醒這裡。
/// - 入站訊息數記在每條連線的 attachment(休眠不會掉),每分鐘由 alarm 彙總回報後台;額度用完以 4429 關閉並拒絕到 UTC 0:00。
/// - 日誌只留聚合數字,不記憑證、房間 id、匿名 id、裝置代號、連線 id、IP 或內容。

const APP_LIMIT = 3;
const REPORT_INTERVAL_MS = 60_000;
/// 連線或離開後盡快回報(但不是立刻,同一時間的多次變動合併成一份)。
const CHANGE_REPORT_DELAY_MS = 5_000;
const CONNECTION_ID_BYTES = 16;
const CLOSE_REPLACED = 4000;
const CLOSE_QUOTA = 4429;
const CLOSE_UNSUPPORTED = 1003;

type Attachment = { role: "host" | "app"; dev: string | null; id: string | null; messages: number; gone: boolean };
type Meta = { room: string; sub: string };
type Report = { id: string; messages: number; devices: string[] };

function utcDay(now: number): string {
  return new Date(now).toISOString().slice(0, 10);
}

function nextUtcMidnight(now: number): number {
  const date = new Date(now);
  return Date.UTC(date.getUTCFullYear(), date.getUTCMonth(), date.getUTCDate() + 1);
}

function toHex(bytes: Uint8Array): string {
  return [...bytes].map((byte) => byte.toString(16).padStart(2, "0")).join("");
}

function fromHex(hex: string): Uint8Array {
  return new Uint8Array(hex.match(/../g)!.map((pair) => parseInt(pair, 16)));
}

export class Room extends DurableObject<Env> {
  constructor(ctx: DurableObjectState, env: Env) {
    super(ctx, env);
    ctx.setWebSocketAutoResponse(new WebSocketRequestResponsePair("ping", "pong"));
  }

  private attachment(ws: WebSocket): Attachment {
    return ws.deserializeAttachment() as Attachment;
  }

  private live(role: "host" | "app"): { ws: WebSocket; att: Attachment }[] {
    return this.ctx
      .getWebSockets(role)
      .map((ws) => ({ ws, att: this.attachment(ws) }))
      .filter(({ att }) => !att.gone);
  }

  private notify(ws: WebSocket, message: Record<string, unknown>) {
    try {
      ws.send(JSON.stringify(message));
    } catch {
      // 對方剛好斷線:它的關閉事件會處理後續。
    }
  }

  /// 把連線標成已處理(不再通知對方它的離開),再以指定關閉碼關掉。
  private retire(ws: WebSocket, code: number, reason: string) {
    ws.serializeAttachment({ ...this.attachment(ws), gone: true });
    try {
      ws.close(code, reason);
    } catch {
      // 已經關了。
    }
  }

  private async ensureAlarm(at: number) {
    const current = await this.ctx.storage.getAlarm();
    if (current === null || current > at) {
      await this.ctx.storage.setAlarm(at);
    }
  }

  async fetch(request: Request): Promise<Response> {
    try {
      return await this.admit(request);
    } catch (error) {
      if (error instanceof RelayError) {
        console.log(JSON.stringify({ event: "reject", code: error.code }));
        return errorResponse(error);
      }
      throw error;
    }
  }

  private async admit(request: Request): Promise<Response> {
    const role = request.headers.get("x-relay-role") as "host" | "app";
    const room = request.headers.get("x-relay-room")!;
    const sub = request.headers.get("x-relay-sub")!;
    const dev = request.headers.get("x-relay-dev");
    const now = Date.now();

    const exhaustedDay = await this.ctx.storage.get<string>("exhaustedDay");
    if (exhaustedDay === utcDay(now)) {
      throw new RelayError(429, "relay_quota_exhausted", "Today's relay quota has been used up.", {
        "retry-after": String(Math.ceil((nextUtcMidnight(now) - now) / 1000)),
      });
    }

    const apps = this.live("app");
    if (role === "app" && !apps.some(({ att }) => att.dev === dev) && apps.length >= APP_LIMIT) {
      throw new RelayError(409, "relay_device_limit", "This host already has the maximum number of connected devices.");
    }

    const meta = await this.ctx.storage.get<Meta>("meta");
    if (meta?.room !== room || meta.sub !== sub) {
      await this.ctx.storage.put("meta", { room, sub } satisfies Meta);
    }

    // 先處理被取代的舊連線,再接受新的:主機看到的順序是舊的離開、新的上來。
    if (role === "host") {
      for (const { ws } of this.live("host")) {
        this.retire(ws, CLOSE_REPLACED, "replaced");
      }
    } else {
      for (const { ws, att } of apps.filter(({ att }) => att.dev === dev)) {
        this.retire(ws, CLOSE_REPLACED, "replaced");
        for (const host of this.live("host")) {
          this.notify(host.ws, { type: "app", state: "down", id: att.id });
        }
      }
    }

    const pair = new WebSocketPair();
    const [client, server] = [pair[0], pair[1]];
    const id = role === "app" ? toHex(crypto.getRandomValues(new Uint8Array(CONNECTION_ID_BYTES))) : null;
    this.ctx.acceptWebSocket(server, [role]);
    server.serializeAttachment({ role, dev, id, messages: 0, gone: false } satisfies Attachment);

    if (role === "host") {
      for (const { ws, att } of this.live("app")) {
        this.notify(server, { type: "app", state: "up", id: att.id });
        this.notify(ws, { type: "peer", state: "up" });
      }
    } else {
      const hosts = this.live("host");
      this.notify(server, { type: "peer", state: hosts.length > 0 ? "up" : "down" });
      for (const host of hosts) {
        this.notify(host.ws, { type: "app", state: "up", id });
      }
    }

    if (role === "app") {
      await this.changed();
    }
    console.log(JSON.stringify({ event: "connect", role }));
    return new Response(null, { status: 101, webSocket: client });
  }

  /// app 連線有增減,下一份回報要換成新的裝置清單。
  private async changed() {
    await this.ctx.storage.put("dirty", true);
    await this.ensureAlarm(Date.now() + CHANGE_REPORT_DELAY_MS);
  }

  async webSocketMessage(ws: WebSocket, message: string | ArrayBuffer): Promise<void> {
    const att = this.attachment(ws);
    if (att.gone) {
      return;
    }
    if (typeof message === "string") {
      // 資料一律是二進位;文字訊息(協定 ping 除外,它在這之前就被自動回覆了)不是合法的客戶端。
      ws.close(CLOSE_UNSUPPORTED, "binary only");
      return;
    }
    ws.serializeAttachment({ ...att, messages: att.messages + 1 });
    await this.ensureAlarm(Date.now() + REPORT_INTERVAL_MS);

    if (att.role === "app") {
      const hosts = this.live("host");
      if (hosts.length === 0) {
        this.notify(ws, { type: "dropped", reason: "host_offline" });
        return;
      }
      const framed = new Uint8Array(CONNECTION_ID_BYTES + message.byteLength);
      framed.set(fromHex(att.id!), 0);
      framed.set(new Uint8Array(message), CONNECTION_ID_BYTES);
      hosts[0]!.ws.send(framed);
      return;
    }

    if (message.byteLength < CONNECTION_ID_BYTES) {
      ws.close(CLOSE_UNSUPPORTED, "frame too short");
      return;
    }
    const id = toHex(new Uint8Array(message, 0, CONNECTION_ID_BYTES));
    const target = this.live("app").find(({ att: candidate }) => candidate.id === id);
    if (target === undefined) {
      this.notify(ws, { type: "dropped", reason: "app_offline", id });
      return;
    }
    target.ws.send(message.slice(CONNECTION_ID_BYTES));
  }

  async webSocketClose(ws: WebSocket, code: number): Promise<void> {
    await this.left(ws, code);
    try {
      // 1005、1006、1015 只是狀態,不能當成關閉碼送出去。
      ws.close(code === 1005 || code === 1006 || code === 1015 ? 1000 : code);
    } catch {
      // 對方已經關了。
    }
  }

  async webSocketError(ws: WebSocket): Promise<void> {
    await this.left(ws, 1006);
  }

  private async left(ws: WebSocket, code: number) {
    const att = this.attachment(ws);
    if (att.messages > 0) {
      // 還沒被 alarm 彙總的訊息數併入待回報,不因為連線關閉而遺失。
      ws.serializeAttachment({ ...att, messages: 0 });
      await this.ctx.storage.put("pending", ((await this.ctx.storage.get<number>("pending")) ?? 0) + att.messages);
    }
    console.log(JSON.stringify({ event: "close", code }));
    if (att.gone) {
      return;
    }
    ws.serializeAttachment({ ...this.attachment(ws), gone: true });
    if (att.role === "host") {
      for (const app of this.live("app")) {
        this.notify(app.ws, { type: "peer", state: "down" });
      }
    } else {
      for (const host of this.live("host")) {
        this.notify(host.ws, { type: "app", state: "down", id: att.id });
      }
      await this.changed();
    }
  }

  async alarm(): Promise<void> {
    const storage = this.ctx.storage;
    let pending = (await storage.get<number>("pending")) ?? 0;
    for (const ws of this.ctx.getWebSockets()) {
      const att = this.attachment(ws);
      if (att.messages > 0) {
        pending += att.messages;
        ws.serializeAttachment({ ...att, messages: 0 });
      }
    }
    const devices = [...new Set(this.live("app").map(({ att }) => att.dev!))];
    let report = await storage.get<Report>("report");
    if (report === undefined && (pending > 0 || devices.length > 0 || (await storage.get<boolean>("dirty")) === true)) {
      report = { id: crypto.randomUUID(), messages: pending, devices };
      pending = 0;
      await storage.put({ pending, report, dirty: false });
    } else {
      await storage.put("pending", pending);
    }

    if (report !== undefined) {
      await this.send(report);
    }

    if ((await storage.get<Report>("report")) !== undefined || pending > 0 || this.live("app").length > 0) {
      await this.ensureAlarm(Date.now() + REPORT_INTERVAL_MS);
    }
  }

  /// 把一份回報送到後台(#76)。成功就清掉;網路或 5xx 失敗保留,下次用同一個回報 id 重送(後台以 id 去重);
  /// 其他 4xx(例如配對已撤銷)重送也不會成功,丟棄。後台回的剩餘額度為 0 就關掉所有連線。
  private async send(report: Report) {
    const meta = (await this.ctx.storage.get<Meta>("meta"))!;
    const response = await fetch(`${this.env.BACKEND_URL}/v1/relay/usage-report`, {
      method: "POST",
      headers: { authorization: `Bearer ${this.env.RELAY_REPORT_SECRET}`, "content-type": "application/json" },
      body: JSON.stringify({ reportId: report.id, room: meta.room, sub: meta.sub, messages: report.messages, devices: report.devices }),
    }).catch(() => null);

    if (response?.ok) {
      await this.ctx.storage.delete("report");
      console.log(JSON.stringify({ event: "report", messages: report.messages }));
      const { remaining } = (await response.json().catch(() => ({}))) as { remaining?: unknown };
      if (typeof remaining === "number" && remaining <= 0) {
        await this.exhaust();
      }
    } else if (response !== null && response.status >= 400 && response.status < 500 && response.status !== 408 && response.status !== 429) {
      await this.ctx.storage.delete("report");
      console.log(JSON.stringify({ event: "report_dropped", status: response.status }));
    } else {
      console.log(JSON.stringify({ event: "report_failed" }));
    }
  }

  private async exhaust() {
    await this.ctx.storage.put("exhaustedDay", utcDay(Date.now()));
    const open = this.ctx.getWebSockets().filter((ws) => !this.attachment(ws).gone);
    for (const ws of open) {
      this.retire(ws, CLOSE_QUOTA, "relay_quota_exhausted");
    }
    // 有連線被關才需要補報(裝置清單變空);已經沒連線時再回報 remaining 0 不能重新排 alarm,否則會一直循環到 UTC 0:00。
    if (open.length > 0) {
      await this.changed();
    }
  }
}
