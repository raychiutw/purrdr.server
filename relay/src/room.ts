import { DurableObject } from "cloudflare:workers";
import { errorResponse, RelayError } from "./errors";

/// 一台主機一個房間(purrdr.server#77、ADR-0018、ADR-0019):Hibernation API、SQLite-backed。
/// - 主機單連線(新的取代舊的);app 最多 3 條,同一個裝置代號重連取代自己。
/// - 每條 app 連線有不透明的連線 id;app → 主機的資料前面接 16 位元組的連線 id,主機 → app 同樣用前綴指定對象。
/// - 不暫存:對方不在線就丟棄並回報。協定 ping 由執行環境自動回 pong,不喚醒這裡。
/// - 日誌只留聚合數字,不記憑證、房間 id、匿名 id、裝置代號、連線 id、IP 或內容。

const APP_LIMIT = 3;
const CONNECTION_ID_BYTES = 16;
const CLOSE_REPLACED = 4000;
const CLOSE_UNSUPPORTED = 1003;

/// 連線的角色:主機服務或 app。
export type RelayRole = "host" | "app";

type Attachment = { role: RelayRole; dev: string | null; id: string | null; gone: boolean };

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

  private live(role: RelayRole): { ws: WebSocket; att: Attachment }[] {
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
    const role = request.headers.get("x-relay-role") as RelayRole;
    const dev = request.headers.get("x-relay-dev");

    const apps = this.live("app");
    if (role === "app" && !apps.some(({ att }) => att.dev === dev) && apps.length >= APP_LIMIT) {
      throw new RelayError(409, "relay_device_limit", "This host already has the maximum number of connected devices.");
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
    server.serializeAttachment({ role, dev, id, gone: false } satisfies Attachment);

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

    console.log(JSON.stringify({ event: "connect", role }));
    return new Response(null, { status: 101, webSocket: client });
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
    this.left(ws, code);
    try {
      // 1005、1006、1015 只是狀態,不能當成關閉碼送出去。
      ws.close(code === 1005 || code === 1006 || code === 1015 ? 1000 : code);
    } catch {
      // 對方已經關了。
    }
  }

  async webSocketError(ws: WebSocket): Promise<void> {
    this.left(ws, 1006);
  }

  private left(ws: WebSocket, code: number) {
    const att = this.attachment(ws);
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
    }
  }
}
