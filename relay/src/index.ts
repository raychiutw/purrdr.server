import { Room } from "./room";
import { errorResponse, RelayError } from "./errors";
import { fromHex, HEX_64, toHex, unauthorized } from "./shared";
import relayVersion from "../version.json";

export { Room };

/// 中繼服務入口(purrdr.server#77、ADR-0018、ADR-0032):驗房間金鑰,通過就把連線交給那個房間(Durable Object)。
/// 不連後台、不連 D1、不存會員資料;金鑰一律放 header(不放 URL),日誌只留聚合數字。

const KEY_HEADER = "purrdr-relay-key";
const ROOM_HEADER = "purrdr-room";
// 房間建在第一次 get() 附近的機房且不再搬;指定東北亞,best effort、只影響新房間。
const ROOM_LOCATION_HINT: DurableObjectLocationHint = "apac-ne";

/// SHA-256(解碼後的 32 bytes),寫成 64 位小寫 hex:房間 id 與 app 金鑰雜湊都是這個。
async function hashKey(keyHex: string): Promise<string> {
  return toHex(new Uint8Array(await crypto.subtle.digest("SHA-256", fromHex(keyHex))));
}

function requireKey(request: Request): string {
  const key = request.headers.get(KEY_HEADER);
  if (key === null || !HEX_64.test(key)) {
    throw unauthorized();
  }
  return key;
}

export default {
  async fetch(request, env): Promise<Response> {
    try {
      const { pathname } = new URL(request.url);
      if (pathname === "/version") {
        if (request.method !== "GET") {
          throw new RelayError(405, "method_not_allowed", "Only GET is allowed.", { allow: "GET" });
        }
        return Response.json({ version: relayVersion.version }, { headers: { "cache-control": "no-store" } });
      }
      if (pathname !== "/v1/host" && pathname !== "/v1/app") {
        throw new RelayError(404, "not_found", "Not found.");
      }
      if (request.headers.get("upgrade")?.toLowerCase() !== "websocket") {
        throw new RelayError(426, "upgrade_required", "This endpoint only accepts WebSocket connections.");
      }
      const key = requireKey(request);
      // 轉給房間的只有驗過的欄位,不帶原請求的其他 header(尤其不能讓外部自己塞 x-relay-*)。
      const forwardedHeaders: Record<string, string> = { upgrade: "websocket" };
      let roomId: string;
      if (pathname === "/v1/host") {
        roomId = await hashKey(key);
        forwardedHeaders["x-relay-role"] = "host";
      } else {
        const room = request.headers.get(ROOM_HEADER);
        if (room === null || !HEX_64.test(room)) {
          throw unauthorized();
        }
        roomId = room;
        forwardedHeaders["x-relay-role"] = "app";
        forwardedHeaders["x-relay-key-hash"] = await hashKey(key);
      }
      return await env.ROOM.get(env.ROOM.idFromName(roomId), { locationHint: ROOM_LOCATION_HINT }).fetch(new Request("https://room.internal/connect", { headers: forwardedHeaders }));
    } catch (error) {
      if (error instanceof RelayError) {
        console.log(JSON.stringify({ event: "reject", code: error.code }));
        return errorResponse(error);
      }
      throw error;
    }
  },
} satisfies ExportedHandler<Env>;
