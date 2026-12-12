import { DurableObject } from "cloudflare:workers";
import { errorResponse, RelayError } from "./errors";
import { fromHex, HEX_64, toHex, unauthorized } from "./shared";

/// 一台主機一個房間(purrdr.server#77、ADR-0018、ADR-0032):Hibernation API、SQLite-backed。
/// - 主機單連線(新的取代舊的);app 最多 3 條,同一把 app 金鑰(以雜湊區分)重連取代自己。
/// - 主機以文字訊息整份推送 app 金鑰雜湊清單,存在房間儲存空間;清單外的 app 進不來,被移除的 device 金鑰立刻斷線。
/// - 每條 app 連線有不透明的連線 id;app → 主機的資料前面接 16 位元組的連線 id,主機 → app 同樣用前綴指定對象。
/// - 不暫存:對方不在線就丟棄並回報。協定 ping 由執行環境自動回 pong,不喚醒這裡。
/// - 日誌只留聚合數字,不記金鑰、金鑰雜湊、房間 id、連線 id、IP 或內容。

const APP_LIMIT = 3;
const CONNECTION_ID_BYTES = 16;
const CLOSE_REPLACED = 4000;
const CLOSE_REVOKED = 4001;
const CLOSE_UNSUPPORTED = 1003;
const MAX_KEYS = 256;
const MAX_LIST_BYTES = 32 * 1024;
const PAIRING_TTL_MS = 5 * 60_000;
const PAIRING_RECORD_RETENTION_MS = 24 * 60 * 60_000;
const STORAGE_KEY = "appKeys";

type KeyScope = "device" | "pairing";

/// 主機送來的清單項目。
type KeyEntry = { hash: string; scope: KeyScope };

/// 房間存的清單:雜湊 → scope;配對用金鑰另記第一次收到的時間(到期以它起算,移出再加回也不重算)。
type StoredKeys = { scopes: Record<string, KeyScope>; pairingFirstSeenAt: Record<string, number> };

/// 連線的角色:主機服務或 app。
export type RelayRole = "host" | "app";

type HostAttachment = { role: "host"; gone: boolean };
type AppAttachment = { role: "app"; keyHash: string; scope: KeyScope; id: string; gone: boolean };
type Attachment = HostAttachment | AppAttachment;

export class Room extends DurableObject<Env> {
  constructor(ctx: DurableObjectState, env: Env) {
    super(ctx, env);
    ctx.setWebSocketAutoResponse(new WebSocketRequestResponsePair("ping", "pong"));
  }

  private attachment(ws: WebSocket): Attachment {
    return ws.deserializeAttachment() as Attachment;
  }

  private live(role: "host"): { ws: WebSocket; att: HostAttachment }[];
  private live(role: "app"): { ws: WebSocket; att: AppAttachment }[];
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
    if (role === "host") {
      return this.admitHost();
    }
    const keyHash = request.headers.get("x-relay-key-hash");
    const scope = keyHash === null ? null : await this.scopeFor(keyHash);
    if (keyHash === null || scope === null) {
      throw unauthorized();
    }
    return this.admitApp(keyHash, scope);
  }

  private admitHost(): Response {
    // 先處理被取代的舊連線,再接受新的:主機看到的順序是舊的離開、新的上來。
    for (const { ws } of this.live("host")) {
      this.retire(ws, CLOSE_REPLACED, "replaced");
    }
    const pair = new WebSocketPair();
    const [client, server] = [pair[0], pair[1]];
    this.ctx.acceptWebSocket(server, ["host"]);
    server.serializeAttachment({ role: "host", gone: false } satisfies HostAttachment);

    for (const { ws, att } of this.live("app")) {
      this.notify(server, { type: "app", state: "up", id: att.id, scope: att.scope });
      this.notify(ws, { type: "peer", state: "up" });
    }
    console.log(JSON.stringify({ event: "connect", role: "host" }));
    return new Response(null, { status: 101, webSocket: client });
  }

  private admitApp(keyHash: string, scope: KeyScope): Response {
    const apps = this.live("app");
    if (!apps.some(({ att }) => att.keyHash === keyHash) && apps.length >= APP_LIMIT) {
      throw new RelayError(409, "relay_device_limit", "This host already has the maximum number of connected devices.");
    }
    for (const { ws, att } of apps.filter(({ att }) => att.keyHash === keyHash)) {
      this.retire(ws, CLOSE_REPLACED, "replaced");
      for (const host of this.live("host")) {
        this.notify(host.ws, { type: "app", state: "down", id: att.id });
      }
    }
    const pair = new WebSocketPair();
    const [client, server] = [pair[0], pair[1]];
    const id = toHex(crypto.getRandomValues(new Uint8Array(CONNECTION_ID_BYTES)));
    this.ctx.acceptWebSocket(server, ["app"]);
    server.serializeAttachment({ role: "app", keyHash, scope, id, gone: false } satisfies AppAttachment);

    const hosts = this.live("host");
    this.notify(server, { type: "peer", state: hosts.length > 0 ? "up" : "down" });
    for (const host of hosts) {
      this.notify(host.ws, { type: "app", state: "up", id, scope });
    }
    console.log(JSON.stringify({ event: "connect", role: "app" }));
    return new Response(null, { status: 101, webSocket: client });
  }

  /// 這把金鑰雜湊目前的 scope;不在清單、或配對用的已過 5 分鐘就是 null。
  private async scopeFor(keyHash: string): Promise<KeyScope | null> {
    const stored = await this.ctx.storage.get<StoredKeys>(STORAGE_KEY);
    const scope = stored?.scopes[keyHash];
    if (scope === undefined) {
      return null;
    }
    if (scope === "pairing" && Date.now() >= (stored?.pairingFirstSeenAt[keyHash] ?? 0) + PAIRING_TTL_MS) {
      return null;
    }
    return scope;
  }

  /// 驗證並套用主機送來的整份清單;不合格整份拒絕、保留舊清單。
  private async applyKeyList(host: WebSocket, text: string) {
    const parsed = parseKeyList(text);
    if (parsed === null) {
      this.notify(host, { type: "app_keys", state: "rejected" });
      return;
    }
    const previous = await this.ctx.storage.get<StoredKeys>(STORAGE_KEY);
    const now = Date.now();
    const next: StoredKeys = { scopes: {}, pairingFirstSeenAt: {} };
    // 已過期的紀錄保留一陣子:移出清單再加回,不能因此重新起算。
    for (const [hash, firstSeenAt] of Object.entries(previous?.pairingFirstSeenAt ?? {})) {
      if (now - firstSeenAt < PAIRING_RECORD_RETENTION_MS) {
        next.pairingFirstSeenAt[hash] = firstSeenAt;
      }
    }
    for (const { hash, scope } of parsed) {
      next.scopes[hash] = scope;
      if (scope === "pairing") {
        next.pairingFirstSeenAt[hash] ??= now;
      }
    }
    await this.ctx.storage.put(STORAGE_KEY, next);

    // 配對連線不踢(核准事件還要經它送達),只擋新的;device 金鑰被移除就立刻斷線。
    for (const { ws, att } of this.live("app")) {
      if (att.scope === "device" && next.scopes[att.keyHash] !== "device") {
        this.retire(ws, CLOSE_REVOKED, "revoked");
        this.notify(host, { type: "app", state: "down", id: att.id });
      }
    }
    this.notify(host, { type: "app_keys", state: "applied", count: parsed.length });
  }

  async webSocketMessage(ws: WebSocket, message: string | ArrayBuffer): Promise<void> {
    const att = this.attachment(ws);
    if (att.gone) {
      return;
    }
    if (typeof message === "string") {
      if (att.role === "host") {
        // 主機的文字訊息是控制訊息(協定 ping 在這之前就被自動回覆了);認不得的 type 忽略。
        if (looksLikeKeyList(message)) {
          await this.applyKeyList(ws, message);
        }
        return;
      }
      // app 的資料一律是二進位;文字訊息不是合法的客戶端。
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
      framed.set(fromHex(att.id), 0);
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

/// 只看 type 決定要不要處理;其餘欄位交給 parseKeyList 嚴格檢查。壞掉的 JSON 當成要處理的清單(回 rejected)。
function looksLikeKeyList(text: string): boolean {
  if (text.length > MAX_LIST_BYTES) {
    return true;
  }
  try {
    return (JSON.parse(text) as { type?: unknown } | null)?.type === "app_keys";
  } catch {
    return true;
  }
}

/// 嚴格解析 `{"type":"app_keys","v":1,"keys":[{"hash","scope"}]}`;任何不合格回 null。
function parseKeyList(text: string): KeyEntry[] | null {
  if (new TextEncoder().encode(text).byteLength > MAX_LIST_BYTES) {
    return null;
  }
  let body: { type?: unknown; v?: unknown; keys?: unknown };
  try {
    body = JSON.parse(text);
  } catch {
    return null;
  }
  if (body === null || typeof body !== "object" || body.type !== "app_keys" || body.v !== 1 || !Array.isArray(body.keys) || body.keys.length > MAX_KEYS) {
    return null;
  }
  const seen = new Set<string>();
  const entries: KeyEntry[] = [];
  for (const item of body.keys as { hash?: unknown; scope?: unknown }[]) {
    if (item === null || typeof item !== "object" || typeof item.hash !== "string" || !HEX_64.test(item.hash) || (item.scope !== "device" && item.scope !== "pairing") || seen.has(item.hash)) {
      return null;
    }
    seen.add(item.hash);
    entries.push({ hash: item.hash, scope: item.scope });
  }
  return entries;
}
