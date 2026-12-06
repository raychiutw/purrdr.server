import { env, exports } from "cloudflare:workers";
import { SignJWT, importPKCS8 } from "jose";
import { expect, vi } from "vitest";

/// 中繼服務測試的共用工具:假扮後台簽憑證、從 HTTP 入口開 WebSocket、假的後台用量回報端點。

export const ROOM = "1".repeat(32);
export const OTHER_ROOM = "2".repeat(32);
export const SUB = "a".repeat(32);
export const DEV_1 = "d1".repeat(32);
export const DEV_2 = "d2".repeat(32);
export const DEV_3 = "d3".repeat(32);
export const DEV_4 = "d4".repeat(32);

export type TicketOptions = {
  role?: string;
  room?: string;
  sub?: string;
  dev?: string | null;
  /// 距離現在多少秒到期(負數 = 已過期)。
  expiresIn?: number;
  issuer?: string;
  audience?: string;
  privateKey?: CryptoKey;
};

export async function ticket(options: TicketOptions = {}): Promise<string> {
  const role = options.role ?? "host";
  const claims: Record<string, unknown> = { role, room: options.room ?? ROOM };
  const dev = options.dev === undefined ? (role === "app" ? DEV_1 : null) : options.dev;
  if (dev !== null) {
    claims.dev = dev;
  }
  const now = Math.floor(Date.now() / 1000);
  const key = options.privateKey ?? (await importPKCS8(env.TEST_RELAY_TICKET_PRIVATE_KEY, "ES256"));
  return new SignJWT(claims)
    .setProtectedHeader({ alg: "ES256" })
    .setIssuer(options.issuer ?? "purrdr-backend")
    .setAudience(options.audience ?? "purrdr-relay")
    .setSubject(options.sub ?? SUB)
    .setIssuedAt(now)
    .setExpirationTime(now + (options.expiresIn ?? 120))
    .sign(key);
}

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

/// 從 HTTP 入口升級成 WebSocket;失敗(沒升級)時 client 是 null,回傳原本的回應。
export async function connect(token: string | null, extra: Record<string, string> = {}): Promise<Upgrade> {
  const headers: Record<string, string> = { upgrade: "websocket", ...extra };
  if (token !== null) {
    headers.authorization = `Bearer ${token}`;
  }
  const response = await exports.default.fetch("https://relay.test/", { headers });
  const socket = response.webSocket;
  return { response, client: socket ? new Client(socket) : null };
}

export async function open(options: TicketOptions): Promise<Client> {
  const { response, client } = await connect(await ticket(options));
  expect(response.status, "upgrade should succeed").toBe(101);
  return client!;
}

export const openHost = (options: TicketOptions = {}) => open({ role: "host", ...options });
export const openApp = (options: TicketOptions = {}) => open({ role: "app", ...options });

export function toHex(bytes: Uint8Array): string {
  return [...bytes].map((byte) => byte.toString(16).padStart(2, "0")).join("");
}

export function bytes(...values: number[]): Uint8Array {
  return new Uint8Array(values);
}

/// 把連線 id(32 hex)接在 payload 前面,組出主機要送的格式。
export function toApp(id: string, payload: Uint8Array): Uint8Array {
  const out = new Uint8Array(16 + payload.length);
  out.set(new Uint8Array(id.match(/../g)!.map((pair) => parseInt(pair, 16))), 0);
  out.set(payload, 16);
  return out;
}

export function split(frame: Frame): { id: string; payload: number[] } {
  expect(typeof frame).not.toBe("string");
  const view = new Uint8Array(frame as ArrayBuffer);
  return { id: toHex(view.slice(0, 16)), payload: [...view.slice(16)] };
}

export type ReportBody = { reportId: string; room: string; sub: string; messages: number; devices: string[] };

/// 假的後台:記下用量回報,回應內容由測試決定。
export class FakeBackend {
  calls: { body: ReportBody; authorization: string | null }[] = [];
  status = 200;
  remaining = 100_000;
  private spy: ReturnType<typeof vi.spyOn> | undefined;

  install() {
    this.calls = [];
    this.status = 200;
    this.remaining = 100_000;
    const original = globalThis.fetch;
    this.spy = vi.spyOn(globalThis, "fetch").mockImplementation(async (input, init) => {
      const request = new Request(input, init);
      if (request.url === "https://backend.test/v1/relay/usage-report" && request.method === "POST") {
        this.calls.push({ body: (await request.json()) as ReportBody, authorization: request.headers.get("authorization") });
        if (this.status !== 200) {
          return new Response("{}", { status: this.status });
        }
        return Response.json({ accepted: true, duplicate: false, remaining: this.remaining });
      }
      return original(input, init);
    });
  }

  uninstall() {
    this.spy?.mockRestore();
  }
}

export function roomStub(room = ROOM) {
  return env.ROOM.get(env.ROOM.idFromName(room));
}
