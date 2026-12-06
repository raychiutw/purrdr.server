import { utcDay } from "./daily-limit";
import { relayRemainingToday } from "./relay";
import { ApiError, readJson } from "./http";

/// 中繼服務的用量回報(#76、ADR-0019):每個房間每分鐘一份,帶入站訊息數增量與目前連線中的 app 裝置代號。
/// 只有中繼服務能呼叫(共享密鑰);回報裡只有匿名 id、房間 id、訊息數與不透明的裝置代號,沒有會員資料;日誌不記這些。

const HEX_32 = /^[0-9a-f]{32}$/;
const HEX_64 = /^[0-9a-f]{64}$/;
const MAX_REPORT_ID_LENGTH = 128;
const MAX_MESSAGES = 1_000_000_000;
/// 每個房間最多 3 支 app 裝置;多留一些餘裕,避免中繼服務的上限調整時後台先拒收。
const MAX_DEVICES = 16;
const REPORT_ID_RETENTION_MS = 48 * 3_600_000;

/// `remaining`:這位會員今天(UTC)還剩幾則額度(上限 − 已用,最低 0);中繼服務用它在連線中途判斷額度用完。
export type UsageReportResult = { accepted: true; duplicate: boolean; remaining: number };

function invalid(message: string): ApiError {
  return new ApiError(400, "invalid_request", message);
}

/// 共享密鑰以 `Authorization: Bearer` 帶;先各算 SHA-256 再比,比對時間不隨相同前綴長度變化。
async function requireReportSecret(env: Env, request: Request): Promise<void> {
  if (!env.RELAY_REPORT_SECRET) {
    throw new ApiError(503, "relay_unavailable", "Relay Mode isn't available right now.");
  }
  const provided = /^Bearer (.+)$/.exec(request.headers.get("authorization") ?? "")?.[1] ?? "";
  const encoder = new TextEncoder();
  const [given, expected] = await Promise.all([
    crypto.subtle.digest("SHA-256", encoder.encode(provided)),
    crypto.subtle.digest("SHA-256", encoder.encode(env.RELAY_REPORT_SECRET)),
  ]);
  if (provided === "" || !crypto.subtle.timingSafeEqual(given, expected)) {
    throw new ApiError(401, "invalid_relay_secret", "The relay report credential is invalid.");
  }
}

/// `POST /v1/relay/usage-report`:body `{ reportId, room, sub, messages, devices }`。
/// - `reportId`:這份回報的唯一 id(重試送同一個 id 不重複累加)。
/// - `room`、`sub`:房間 id 與匿名 id,要對得上同一個中繼配對。
/// - `messages`:這段時間的入站訊息數增量,累加到今天(UTC)的用量。
/// - `devices`:目前連線中的 app 裝置代號,整組取代(空陣列 = 沒有)。
export async function receiveUsageReport(env: Env, request: Request): Promise<UsageReportResult> {
  await requireReportSecret(env, request);
  const body = await readJson(request);

  const reportId = body.reportId;
  if (typeof reportId !== "string" || reportId.length === 0 || reportId.length > MAX_REPORT_ID_LENGTH) {
    throw invalid(`reportId must be a string of 1-${MAX_REPORT_ID_LENGTH} characters.`);
  }
  const { room, sub } = body;
  if (typeof room !== "string" || !HEX_32.test(room) || typeof sub !== "string" || !HEX_32.test(sub)) {
    throw invalid("room and sub must be 32 lowercase hex characters.");
  }
  const { messages } = body;
  if (typeof messages !== "number" || !Number.isInteger(messages) || messages < 0 || messages > MAX_MESSAGES) {
    throw invalid(`messages must be an integer between 0 and ${MAX_MESSAGES}.`);
  }
  if (!Array.isArray(body.devices) || body.devices.length > MAX_DEVICES || !body.devices.every((code) => typeof code === "string" && HEX_64.test(code))) {
    throw invalid(`devices must be an array of at most ${MAX_DEVICES} 64-character lowercase hex device codes.`);
  }
  const devices = [...new Set(body.devices as string[])];

  const owner = await env.DB.prepare("SELECT m.id AS member_id, m.relay_anon_id FROM relay_pairings p JOIN members m ON m.id = p.member_id WHERE p.room_id = ?")
    .bind(room)
    .first<{ member_id: string; relay_anon_id: string | null }>();
  if (owner === null) {
    throw new ApiError(404, "relay_room_unknown", "This room isn't registered.");
  }
  if (owner.relay_anon_id !== sub) {
    throw invalid("sub doesn't match this room.");
  }

  const seen = await env.DB.prepare("SELECT 1 AS found FROM relay_reports WHERE id = ?").bind(reportId).first();
  if (seen !== null) {
    return { accepted: true, duplicate: true, remaining: await relayRemainingToday(env, owner.member_id, Date.now()) };
  }

  const now = Date.now();
  try {
    // 一個交易:任何一句失敗(包括同時到的重複回報撞到 relay_reports 的主鍵)都整批回滾,不會只累加一半。
    await env.DB.batch([
      env.DB.prepare("DELETE FROM relay_reports WHERE received_at < ?").bind(now - REPORT_ID_RETENTION_MS),
      env.DB.prepare(
        `INSERT INTO relay_daily_usage (member_id, day, used) VALUES (?1, ?2, ?3)
         ON CONFLICT (member_id, day) DO UPDATE SET used = used + excluded.used`,
      ).bind(owner.member_id, utcDay(now), messages),
      env.DB.prepare("DELETE FROM relay_room_devices WHERE room_id = ?").bind(room),
      ...devices.map((code) =>
        env.DB.prepare("INSERT INTO relay_room_devices (room_id, device_code, reported_at) VALUES (?, ?, ?)").bind(room, code, now),
      ),
      env.DB.prepare("INSERT INTO relay_reports (id, received_at) VALUES (?, ?)").bind(reportId, now),
    ]);
  } catch (error) {
    if (error instanceof Error && /UNIQUE constraint failed: relay_reports/i.test(error.message)) {
      return { accepted: true, duplicate: true, remaining: await relayRemainingToday(env, owner.member_id, Date.now()) };
    }
    throw error;
  }
  return { accepted: true, duplicate: false, remaining: await relayRemainingToday(env, owner.member_id, now) };
}
