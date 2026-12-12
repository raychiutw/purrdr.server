import { decodeProtectedHeader, jwtVerify } from "jose";
import { keyForTicket } from "./jwks";
import { Room } from "./room";
import { errorResponse, RelayError } from "./errors";
import relayVersion from "../version.json";

export { Room };

/// 中繼服務入口(purrdr.server#77、ADR-0018、ADR-0019):只做一件事,驗後台簽的憑證,通過就把連線交給那台主機的房間(Durable Object)。
/// 不連 D1、不存會員資料;憑證只在升級連線時檢查,撤銷不會踢掉已連線的人。日誌只留聚合數字。

const ISSUER = "purrdr-backend";
const AUDIENCE = "purrdr-relay";
const HEX_32 = /^[0-9a-f]{32}$/;
const HEX_64 = /^[0-9a-f]{64}$/;

export type VerifiedTicket = { role: "host" | "app"; room: string; sub: string; dev: string | null };

function invalidTicket(): RelayError {
  return new RelayError(401, "invalid_relay_ticket", "The relay ticket is missing, invalid or expired.");
}

/// 依 kid 取後台公鑰清單中的公鑰驗簽名、到期、發行者與對象,再檢查內容欄位的格式;任何一項不對都是同一個 401(不透露哪一項)。
export async function verifyTicket(env: Env, request: Request): Promise<VerifiedTicket> {
  const token = /^Bearer (.+)$/.exec(request.headers.get("authorization") ?? "")?.[1];
  if (token === undefined) {
    throw invalidTicket();
  }
  let claims: Record<string, unknown>;
  let publicKey: CryptoKey | null;
  try {
    publicKey = await keyForTicket(env.BACKEND_URL!, decodeProtectedHeader(token));
  } catch (error) {
    if (error instanceof RelayError) {
      throw error;
    }
    throw invalidTicket();
  }
  if (publicKey === null) {
    throw invalidTicket();
  }
  try {
    const verified = await jwtVerify(token, publicKey, {
      issuer: ISSUER,
      audience: AUDIENCE,
      algorithms: ["ES256"],
      currentDate: new Date(Date.now()),
    });
    claims = verified.payload;
  } catch {
    throw invalidTicket();
  }
  const { role, room, sub, dev } = claims;
  if ((role !== "host" && role !== "app") || typeof room !== "string" || !HEX_32.test(room) || typeof sub !== "string" || !HEX_32.test(sub)) {
    throw invalidTicket();
  }
  if (role === "app" ? typeof dev !== "string" || !HEX_64.test(dev) : dev !== undefined) {
    throw invalidTicket();
  }
  return { role, room, sub, dev: role === "app" ? (dev as string) : null };
}

export default {
  async fetch(request, env): Promise<Response> {
    try {
      if (new URL(request.url).pathname === "/version") {
        if (request.method !== "GET") {
          throw new RelayError(405, "method_not_allowed", "Only GET is allowed.", { allow: "GET" });
        }
        return Response.json({ version: relayVersion.version }, { headers: { "cache-control": "no-store" } });
      }
      if (request.headers.get("upgrade")?.toLowerCase() !== "websocket") {
        throw new RelayError(426, "upgrade_required", "This endpoint only accepts WebSocket connections.");
      }
      if (!env.BACKEND_URL || !env.RELAY_REPORT_SECRET) {
        throw new RelayError(503, "relay_unavailable", "The relay service isn't available right now.");
      }
      const ticket = await verifyTicket(env, request);
      // 轉給房間的只有驗過的欄位,不帶原請求的其他 header(尤其不能讓外部自己塞 x-relay-*)。
      const forwarded = new Request("https://room.internal/connect", {
        headers: { upgrade: "websocket", "x-relay-role": ticket.role, "x-relay-room": ticket.room, "x-relay-sub": ticket.sub, ...(ticket.dev ? { "x-relay-dev": ticket.dev } : {}) },
      });
      return await env.ROOM.get(env.ROOM.idFromName(ticket.room)).fetch(forwarded);
    } catch (error) {
      if (error instanceof RelayError) {
        console.log(JSON.stringify({ event: "reject", code: error.code }));
        return errorResponse(error);
      }
      throw error;
    }
  },
} satisfies ExportedHandler<Env>;
