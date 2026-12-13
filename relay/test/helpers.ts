import { env, exports } from "cloudflare:workers";
import { expect } from "vitest";

/// 中繼服務測試的共用工具:房間金鑰、從 HTTP 入口開 WebSocket、推送 app 金鑰清單。

/// 32 bytes 的測試金鑰(64 位小寫 hex);每個測試的金鑰互不相同才看得出誰被放行。
export const keyOf = (byte: string): string => byte.repeat(32);
export const HOST_KEY = keyOf("a1");
export const OTHER_HOST_KEY = keyOf("a2");
export const APP_KEY_1 = keyOf("b1");
export const APP_KEY_2 = keyOf("b2");
export const APP_KEY_3 = keyOf("b3");
export const APP_KEY_4 = keyOf("b4");
export const PAIRING_KEY = keyOf("c1");
export const PAIRING_KEY_2 = keyOf("c2");

export function fromHex(hex: string): Uint8Array {
  return new Uint8Array(hex.match(/../g)!.map((pair) => parseInt(pair, 16)));
}

export function toHex(bytes: Uint8Array): string {
  return [...bytes].map((byte) => byte.toString(16).padStart(2, "0")).join("");
}

/// SHA-256(解碼後的 32 bytes),寫成 64 位小寫 hex:房間 id 與金鑰雜湊都是這個。
export async function hashOf(keyHex: string): Promise<string> {
  return toHex(new Uint8Array(await crypto.subtle.digest("SHA-256", fromHex(keyHex))));
}

export const ROOM = await hashOf(HOST_KEY);
export const OTHER_ROOM = await hashOf(OTHER_HOST_KEY);

export type Frame = string | ArrayBuffer;

/// 已接受的客戶端 WebSocket,把收到的訊息與關閉事件存起來,讓測試按順序檢查。
export class Client {
  readonly frames: Frame[] = [];
  closed: { code: number; reason: string } | null = null;

  constructor(readonly ws: WebSocket) {
    ws.accept();
    ws.binaryType = "arraybuffer";
    ws.addEventListener("message", (event) => {
      this.frames.push(event.data as Frame);
    });
    ws.addEventListener("close", (event) => {
      this.closed = { code: event.code, reason: event.reason };
    });
  }

  send(data: string | ArrayBuffer | Uint8Array) {
    this.ws.send(data);
  }

  /// 等到條件成立(收到的訊息或關閉狀態改變)。
  async until<T>(check: () => T | undefined | null | false, label: string): Promise<T> {
    const deadline = Date.now() + 5_000;
    for (;;) {
      const value = check();
      if (value) {
        return value;
      }
      if (Date.now() > deadline) {
        throw new Error(`timeout waiting for ${label}; frames=${JSON.stringify(this.frames.map(describe))} closed=${JSON.stringify(this.closed)}`);
      }
      await new Promise((resolve) => setTimeout(resolve, 5));
    }
  }

  /// 等到收到第 n 則(從 0 起算)訊息。
  async frame(n: number): Promise<Frame> {
    return this.until(() => this.frames[n], `frame ${n}`);
  }

  /// 等到收到一則符合條件的 JSON 控制訊息。
  async control(match: Record<string, unknown>): Promise<Record<string, unknown>> {
    return this.until(() => {
      for (const frame of this.frames) {
        if (typeof frame === "string" && frame.startsWith("{")) {
          const parsed = JSON.parse(frame) as Record<string, unknown>;
          if (Object.entries(match).every(([key, value]) => parsed[key] === value)) {
            return parsed;
          }
        }
      }
      return undefined;
    }, `control ${JSON.stringify(match)}`);
  }

  controls(): Record<string, unknown>[] {
    return this.frames.filter((frame): frame is string => typeof frame === "string" && frame.startsWith("{")).map((frame) => JSON.parse(frame) as Record<string, unknown>);
  }

  async waitClosed(): Promise<{ code: number; reason: string }> {
    return this.until(() => this.closed, "close");
  }

  /// 靜待一小段時間,證明這段時間內沒有收到新訊息。
  async quiet(ms = 60): Promise<void> {
    await new Promise((resolve) => setTimeout(resolve, ms));
  }
}

function describe(frame: Frame): string {
  return typeof frame === "string" ? frame : `binary(${frame.byteLength})`;
}

export type Upgrade = { response: Response; client: Client | null };

async function upgrade(path: string, headers: Record<string, string>): Promise<Upgrade> {
  const response = await exports.default.fetch(`https://relay.test${path}`, { headers: { upgrade: "websocket", ...headers } });
  const socket = response.webSocket;
  return { response, client: socket ? new Client(socket) : null };
}

/// 主機連線;`key` 為 null 時不帶 header。
export function connectHost(key: string | null = HOST_KEY, extra: Record<string, string> = {}): Promise<Upgrade> {
  return upgrade("/v1/host", { ...(key === null ? {} : { "purrdr-relay-key": key }), ...extra });
}

/// app 連線;`room`、`key` 為 null 時不帶 header。
export function connectApp(key: string | null, room: string | null = ROOM, extra: Record<string, string> = {}): Promise<Upgrade> {
  return upgrade("/v1/app", { ...(room === null ? {} : { "purrdr-room": room }), ...(key === null ? {} : { "purrdr-relay-key": key }), ...extra });
}

export async function openHost(key = HOST_KEY): Promise<Client> {
  const { response, client } = await connectHost(key);
  expect(response.status, "host upgrade should succeed").toBe(101);
  return client!;
}

export type KeyEntry = { key: string; scope: "device" | "pairing" };

/// 把整份 app 金鑰清單交給房間,等到中繼回 applied(回覆的筆數與送出的相同)。
export async function publishKeys(host: Client, entries: KeyEntry[]): Promise<void> {
  const keys = await Promise.all(entries.map(async ({ key, scope }) => ({ hash: await hashOf(key), scope })));
  const before = host.controls().filter((control) => control.type === "app_keys").length;
  host.send(JSON.stringify({ type: "app_keys", v: 1, keys }));
  await host.until(() => (host.controls().filter((control) => control.type === "app_keys").length > before ? true : null), "app_keys reply");
  const reply = host.controls().filter((control) => control.type === "app_keys").at(-1)!;
  expect(reply).toEqual({ type: "app_keys", state: "applied", count: entries.length });
}

export const devices = (...keys: string[]): KeyEntry[] => keys.map((key) => ({ key, scope: "device" }));

/// 開主機並交出清單,回傳主機連線:大多數測試的起點。
export async function startRoom(entries: KeyEntry[] = devices(APP_KEY_1, APP_KEY_2, APP_KEY_3, APP_KEY_4)): Promise<Client> {
  const host = await openHost();
  await publishKeys(host, entries);
  return host;
}

export async function openApp(key = APP_KEY_1, room = ROOM): Promise<Client> {
  const { response, client } = await connectApp(key, room);
  expect(response.status, "app upgrade should succeed").toBe(101);
  return client!;
}

export function bytes(...values: number[]): Uint8Array {
  return new Uint8Array(values);
}

/// 把連線 id(32 hex)接在 payload 前面,組出主機要送的格式。
export function toApp(id: string, payload: Uint8Array): Uint8Array {
  const out = new Uint8Array(16 + payload.length);
  out.set(fromHex(id), 0);
  out.set(payload, 16);
  return out;
}

export function split(frame: Frame): { id: string; payload: number[] } {
  expect(typeof frame).not.toBe("string");
  const view = new Uint8Array(frame as ArrayBuffer);
  return { id: toHex(view.slice(0, 16)), payload: [...view.slice(16)] };
}

export function roomStub(room = ROOM) {
  return env.ROOM.get(env.ROOM.idFromName(room));
}

export async function errorCode(response: Response): Promise<string> {
  return ((await response.json()) as { error: { code: string } }).error.code;
}
