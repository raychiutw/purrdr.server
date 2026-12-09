import { sha256Hex } from "./identity";
import { ApiError, HEX_64, invalid, readJson, readLimitedJson, readOptionalBoolean, rejectUnknownFields, requireKey, requireString } from "./http";
import { MAX_HOST_NAME_LENGTH, readIcon, readLabel } from "./host-label";
import { legacyDeviceId, readDeviceIdentity } from "./push-devices";
import { isAlwaysDelivered, KIND, LEGACY_DEFAULT_KINDS, readKinds, type KindCode } from "./push-kinds";
import { deliverToApns, subtitleOf } from "./apns";
import { dailyLimit, hasReachedDailyLimit, nextUtcMidnight, utcDay } from "./daily-limit";
import { acceptsKind, pairingKeyHash, pairingRevoked, requirePairing, type Pairing } from "./pairing";
import { deliverWithDailyLimit } from "./push-delivery";
import { activityScopeOfPairings, refreshAfterRevoke } from "./live-activity";
import { presencePayload, type PresenceKind } from "./presence";
import { enqueuePush, pushQueueEnabled } from "./push-queue";
import { sealPreview } from "./push-preview";

/// 推播(#29、purrdr.ios#ADR-0004、ADR-0007)。
///
/// - app(會員)註冊推播配對：送配對密鑰的雜湊、APNs device token、環境與要收的種類。推播不需要 Purrdr Plus(#36),改成每個會員每個 UTC 日的上限。
/// - 主機外掛在 Agent「需要你」或「完成」、主機服務在 Agent「可能卡住」或「仍在等你」時帶密鑰呼叫 `POST /v1/push`:後台算雜湊找到配對、每組密鑰限速、
///   確認種類偏好與每日上限，再自己組 APNs payload 轉送。外掛只能送 workspace 名稱、狀態與 pane id,
///   多帶任何欄位(例如對話內容)一律拒絕，所以對話內容不會經過後台或 APNs。
/// - 主機服務以同一組密鑰送事件(有新版、已更新、已退回),只能帶事件與版本;同一事件 24 小時只送一次。

const DEVICE_TOKEN = /^[0-9a-f]{64,200}$/;
/// Agent 種類:小寫英數、底線、連字號,1 到 32 字元(即時動態共用)。
export const AGENT_KIND = /^[a-z0-9_-]{1,32}$/;
const PANE_ID = /^[A-Za-z0-9:_.-]{1,64}$/;
const ENVIRONMENTS = new Set(["production", "sandbox"]);
/// 外掛可以送的欄位;其他一律拒絕。
const PUSH_FIELDS = new Set(["key", "workspace", "status", "pane", "tab", "agent", "workSeconds", "expiresAt", "preview"]);
/// 方案用量通知(#42)可以送的欄位:不帶 workspace、pane、tab。
const USAGE_PUSH_FIELDS = new Set(["key", "status", "agent", "threshold", "resetsAt", "group", "expiresAt"]);
const USAGE_AGENTS: Record<string, string> = { claude: "Claude", codex: "Codex", agy: "Antigravity" };
/// 選填的模型群組(去重用):1 到 32 個英數、底線、點或連字號。
const USAGE_GROUP = /^[A-Za-z0-9_.-]{1,32}$/;
const USAGE_THRESHOLDS = new Set([80, 95]);
/// resetsAt、expiresAt 是 Unix 秒;上限擋掉誤送毫秒(約西元 2100 年)。
const MAX_UNIX_SECONDS = 4_102_444_800;
/// 主機服務事件可以送的欄位;與上面的狀態形狀互斥。
const HOST_SERVICE_PUSH_FIELDS = new Set(["key", "event", "version", "expiresAt"]);
/// 新裝置核准(#84):只有配對密鑰與選填的到期時間;驗證碼與新裝置名稱一律不收。
const DEVICE_APPROVAL_PUSH_FIELDS = new Set(["key", "event", "expiresAt"]);
/// 測試通知(#19):配對密鑰、事件名與選填的主機名稱，不收 version、pane 等任何其他欄位。
const TEST_PUSH_FIELDS = new Set(["key", "event", "host_name", "expiresAt"]);
export const MAX_TAB_LENGTH = 100;
/// 通知內文預覽(#70,最後回覆的開頭):最長字元數;只有「完成」「需要你」收。主機端會先截到約 60 字元。
const MAX_PREVIEW_LENGTH = 100;
const PREVIEW_STATUSES: ReadonlySet<string> = new Set([KIND.done, KIND.blocked]);
/// 「長時間工作完成」的門檻(秒):固定寫在後台,使用者不能調(#40)。
const LONG_WORK_SECONDS = 600;
const SEMVER = /^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)(?:-[0-9A-Za-z.-]+)?(?:\+[0-9A-Za-z.-]+)?$/;
const MAX_VERSION_LENGTH = 64;
export const MAX_WORKSPACE_LENGTH = 100;
const MAX_PUSH_BODY_BYTES = 2048;

/// 每組密鑰每分鐘最多幾則(行為規格 §9.5 的中繼是每 token 每分鐘 20 則;「需要你」不需要那麼多)。
export const PUSH_RATE_LIMIT = 10;
const PUSH_RATE_WINDOW_MS = 60_000;
/// 主機服務事件同一組密鑰＋event＋version 多久內只送一次。
const HOST_SERVICE_DEDUP_MS = 24 * 60 * 60_000;
/// 新裝置核准:同一組配對多久內只送一次(擋重試與重複請求,不擋隔一段時間的新請求)。
const DEVICE_APPROVAL_DEDUP_MS = 60_000;
/// 佇列暫停:同一組密鑰＋pane 多久內只送一次(只擋重送與重試,「恢復後再暫停」通常相隔更久,會再收到)。
const QUEUE_PAUSED_DEDUP_MS = 60_000;
// MARK: - 推播配對(app)

/// POST /v1/members/me/push-pairings:註冊或更新(APNs token 輪替)一組推播配對。
export async function registerPairing(env: Env, memberId: string, request: Request): Promise<void> {
  const body = await readJson(request);
  const keyHash = requireString(body, "keyHash");
  const platform = requireString(body, "platform");
  const deviceToken = requireString(body, "deviceToken").toLowerCase();
  const environment = requireString(body, "environment");
  if (!HEX_64.test(keyHash)) {
    throw invalid("keyHash must be 64 lowercase hex characters.");
  }
  if (platform !== "apns") {
    throw invalid("Unsupported platform.");
  }
  if (!DEVICE_TOKEN.test(deviceToken)) {
    throw invalid("deviceToken must be hex.");
  }
  if (!ENVIRONMENTS.has(environment)) {
    throw invalid("environment must be production or sandbox.");
  }
  const device = readDeviceIdentity(body);
  const kinds = body.kinds === undefined || body.kinds === null ? null : await readKinds(env, body.kinds, { skipDisabled: true });
  const hostName = readLabel(body.name, "name", MAX_HOST_NAME_LENGTH) ?? null;
  const icon = readIcon(body.icon) ?? null;
  const includePreview = readOptionalBoolean(body.includePreview, "includePreview");

  const existing = await env.DB.prepare("SELECT member_id, device_id FROM push_pairings WHERE key_hash = ?")
    .bind(keyHash)
    .first<{ member_id: string; device_id: string }>();
  if (existing !== null && existing.member_id !== memberId) {
    throw new ApiError(409, "pairing_in_use", "This pairing key belongs to another member.");
  }
  // 舊版 app 不帶 deviceId:沿用這組配對原本的裝置;新配對以 device token 的雜湊當裝置 id。
  const deviceId = device.deviceId ?? existing?.device_id ?? (await legacyDeviceId(deviceToken));

  const now = Date.now();
  const [, saved] = await env.DB.batch([
    // 同一支裝置的所有配對共用一組推播權杖,放在 devices。已有名稱就保留(使用者改過的名稱不被預設名稱蓋掉)。
    env.DB.prepare(
      `INSERT INTO devices (id, member_id, platform, name, model, push_token, push_environment, created_at, last_seen_at)
       VALUES (?1, ?2, 'ios', ?3, ?4, ?5, ?6, ?7, ?7)
       ON CONFLICT (id) DO UPDATE SET
         member_id = excluded.member_id, push_token = excluded.push_token, push_environment = excluded.push_environment,
         name = COALESCE(devices.name, excluded.name), model = COALESCE(excluded.model, devices.model), last_seen_at = excluded.last_seen_at,
         revoked_at = NULL`,
    ).bind(deviceId, memberId, device.name, device.model, deviceToken, environment, now),
    env.DB.prepare(
      `INSERT INTO push_pairings (id, member_id, device_id, key_hash, kinds, host_name, host_icon, host_icon_color, include_preview, created_at, updated_at)
       VALUES (?1, ?2, ?3, ?4, COALESCE(?5, ?6), ?7, ?8, ?9, COALESCE(?11, 0), ?10, ?10)
       ON CONFLICT (key_hash) DO UPDATE SET
         device_id = excluded.device_id, kinds = COALESCE(?5, push_pairings.kinds), updated_at = excluded.updated_at,
         include_preview = COALESCE(?11, push_pairings.include_preview),
         host_name = COALESCE(?7, push_pairings.host_name),
         host_icon = COALESCE(?8, push_pairings.host_icon), host_icon_color = COALESCE(?9, push_pairings.host_icon_color)
       WHERE push_pairings.member_id = excluded.member_id`,
    ).bind(
      crypto.randomUUID(), memberId, deviceId, keyHash, kinds, JSON.stringify(LEGACY_DEFAULT_KINDS), hostName, icon?.symbol ?? null, icon?.color ?? null, now,
      includePreview === undefined ? null : Number(includePreview),
    ),
    env.DB.prepare("DELETE FROM revoked_push_pairings WHERE key_hash = ?").bind(keyHash),
  ]);
  if (saved?.meta.changes === 0) {
    throw new ApiError(409, "pairing_in_use", "This pairing key belongs to another member.");
  }
}

/// DELETE /v1/members/me/push-pairings/{keyHash}:撤銷(只刪自己的;不存在也算成功)。不需要有效訂閱。
export async function revokePairing(env: Env, memberId: string, keyHash: string): Promise<void> {
  const scope = await activityScopeOfPairings(env, memberId, [keyHash]);
  await env.DB.prepare("DELETE FROM push_pairings WHERE key_hash = ? AND member_id = ?").bind(keyHash, memberId).run();
  await refreshAfterRevoke(env, memberId, scope);
}

// MARK: - 送推播(主機外掛)

type PushStatus = typeof KIND.blocked | typeof KIND.done | typeof KIND.stuck | typeof KIND.reminder | typeof KIND.queuePaused;
type HostServiceEvent = "host_service_update_available" | "host_service_updated" | "host_service_update_rolled_back";
/// `preview`(#70)是對話內容:不存 D1、不寫 log;進佇列前換成加密的 `previewSealed`(明文 `preview` 不進佇列),見 `push-preview.ts`。
type StatusPush = { kind: "status"; key: string; workspace: string; status: PushStatus; pane: string | null; tab: string | null; agent?: string | null; workSeconds: number | null; longWork?: boolean; preview?: string; previewSealed?: string };
type HostServicePush = { kind: "host_service"; key: string; event: HostServiceEvent; version: string | null };
/// 使用者在 app 帳號頁按「傳送測試通知」:不是配對的推播種類，不受偏好、去重影響。
type TestPush = { kind: "test"; key: string; hostName: string | null };
/// 方案用量跨過門檻(#42):去重鍵 (會員, agent, resetsAt, threshold)。
type UsagePush = { kind: "usage"; key: string; agent: string; threshold: number; resetsAt: number; group: string | null };
/// 已核准的裝置離線時,請它核准新裝置(#84、purrdr.ios#904):通用句,不帶驗證碼、新裝置名稱或 pane。
type DeviceApprovalPush = { kind: "device_approval"; key: string };
type PushRequest = StatusPush | HostServicePush | TestPush | UsagePush | DeviceApprovalPush;
/// 排進佇列的推播:去掉配對密鑰原文(佇列只帶雜湊)。
type KeylessPush<T> = T extends unknown ? Omit<T, "key"> : never;
/// 主機離線或恢復(排程與心跳觸發,不是 HTTP 請求):只在佇列開啟時入佇列。
type PresencePush = { kind: "presence"; event: PresenceKind };
export type QueuedPushBody = KeylessPush<PushRequest> | PresencePush;

/// 請求內容與選填的到期時間(Unix 秒;到期不屬於通知內容,不進佇列的 `push`)。
type ParsedPush = { push: PushRequest; expiresAtSeconds: number | null };

async function readPushRequest(request: Request): Promise<ParsedPush> {
  const fields = await readLimitedJson(request, MAX_PUSH_BODY_BYTES);
  const push =
    fields.event === undefined
      ? fields.status === "usage"
        ? readUsagePush(fields)
        : readStatusPush(fields)
      : fields.event === "test"
        ? readTestPush(fields)
        : fields.event === KIND.deviceApproval
          ? readDeviceApprovalPush(fields)
          : readHostServicePush(fields);
  return { push, expiresAtSeconds: readExpiresAt(fields.expiresAt) };
}

/// 選填的到期時間(Unix 秒):正整數、不超過約西元 2100 年(擋掉誤送毫秒);沒帶回 null。
function readExpiresAt(value: unknown): number | null {
  if (value === undefined) {
    return null;
  }
  if (typeof value !== "number" || !Number.isSafeInteger(value) || value <= 0 || value > MAX_UNIX_SECONDS) {
    throw invalid("expiresAt must be a Unix timestamp in seconds.");
  }
  return value;
}

/// 兩種推播共用：只接受白名單欄位，並驗證配對密鑰。
function readPushKey(fields: Record<string, unknown>, allowedFields: Set<string>): string {
  rejectUnknownFields(fields, allowedFields);
  return requireKey(fields);
}

function readStatusPush(fields: Record<string, unknown>): StatusPush {
  const key = readPushKey(fields, PUSH_FIELDS);
  const workspace = requireString(fields, "workspace");
  const status = requireString(fields, "status");
  const pane = fields.pane === undefined ? null : fields.pane;
  if ([...workspace].length > MAX_WORKSPACE_LENGTH) {
    throw invalid("workspace is too long.");
  }
  if (!isPushStatus(status)) {
    throw invalid("Unsupported status.");
  }
  if (pane !== null && (typeof pane !== "string" || !PANE_ID.test(pane))) {
    throw invalid("pane must be a herdr pane id.");
  }
  if (status === KIND.queuePaused && pane === null) {
    throw invalid("pane is required for queue_paused.");
  }
  if (fields.preview !== undefined && !PREVIEW_STATUSES.has(status)) {
    throw invalid("preview is only allowed for done and blocked.");
  }
  const preview = readOptionalLabel(fields.preview, "preview", MAX_PREVIEW_LENGTH);
  return {
    kind: "status", key, workspace, status, pane, tab: readOptionalLabel(fields.tab, "tab", MAX_TAB_LENGTH), agent: readOptionalAgent(fields.agent),
    workSeconds: readWorkSeconds(fields.workSeconds),
    ...(preview === null ? {} : { preview }),
  };
}

/// 選填的 Agent 種類(status 推播的 `agent`,與即時動態的 `agent` 同格式);沒帶回 null。
export function readOptionalAgent(value: unknown): string | null {
  if (value === undefined) {
    return null;
  }
  if (typeof value !== "string" || !AGENT_KIND.test(value)) {
    throw invalid("agent is invalid.");
  }
  return value;
}

/// 選填的工作秒數(`done` 事件,#40):非負整數;沒帶回 null,型別不對回 400。
function readWorkSeconds(value: unknown): number | null {
  if (value === undefined) {
    return null;
  }
  if (typeof value !== "number" || !Number.isSafeInteger(value) || value < 0) {
    throw invalid("workSeconds must be a non-negative integer.");
  }
  return value;
}

function readUsagePush(fields: Record<string, unknown>): UsagePush {
  const key = readPushKey(fields, USAGE_PUSH_FIELDS);
  const agent = fields.agent;
  const threshold = fields.threshold;
  const resetsAt = fields.resetsAt;
  if (typeof agent !== "string" || !Object.hasOwn(USAGE_AGENTS, agent)) {
    throw invalid("agent must be claude, codex or agy.");
  }
  if (typeof threshold !== "number" || !USAGE_THRESHOLDS.has(threshold)) {
    throw invalid("threshold must be 80 or 95.");
  }
  if (typeof resetsAt !== "number" || !Number.isSafeInteger(resetsAt) || resetsAt <= 0 || resetsAt > MAX_UNIX_SECONDS) {
    throw invalid("resetsAt must be a Unix timestamp in seconds.");
  }
  const group = fields.group === undefined ? null : fields.group;
  if (group !== null && (typeof group !== "string" || !USAGE_GROUP.test(group))) {
    throw invalid("group must be 1 to 32 letters, digits, underscores, dots or hyphens.");
  }
  return { kind: "usage", key, agent, threshold, resetsAt, group };
}

function readDeviceApprovalPush(fields: Record<string, unknown>): DeviceApprovalPush {
  return { kind: "device_approval", key: readPushKey(fields, DEVICE_APPROVAL_PUSH_FIELDS) };
}

function readTestPush(fields: Record<string, unknown>): TestPush {
  const key = readPushKey(fields, TEST_PUSH_FIELDS);
  return { kind: "test", key, hostName: readOptionalLabel(fields.host_name, "host_name", MAX_HOST_NAME_LENGTH) };
}

/// 選填的顯示名稱(測試通知的 `host_name`、推播標題的 `tab`):控制字元(含換行、跳格、Unicode 行／段分隔符)換成空白後修掉頭尾，
/// 剩下空的當成沒帶;最長 `max` 個字元(以 code point 計)。不是字串或太長回 400。
export function readOptionalLabel(value: unknown, field: string, max: number): string | null {
  if (value === undefined) {
    return null;
  }
  if (typeof value !== "string") {
    throw invalid(`${field} must be a string.`);
  }
  const cleaned = value.replace(/[\p{Cc}\u2028\u2029]+/gu, " ").trim();
  if ([...cleaned].length > max) {
    throw invalid(`${field} is too long.`);
  }
  return cleaned === "" ? null : cleaned;
}

function readHostServicePush(fields: Record<string, unknown>): HostServicePush {
  const key = readPushKey(fields, HOST_SERVICE_PUSH_FIELDS);
  const event = requireString(fields, "event");
  const version = fields.version === undefined ? null : fields.version;
  if (!isHostServiceEvent(event)) {
    throw invalid("Unsupported event.");
  }
  if (version !== null && (typeof version !== "string" || version.length > MAX_VERSION_LENGTH || !SEMVER.test(version))) {
    throw invalid("version must be a semantic version.");
  }
  if (HOST_SERVICE_ALERTS[event].withVersion && version === null) {
    throw invalid("version is required for this event.");
  }
  return { kind: "host_service", key, event, version };
}

function isPushStatus(value: string): value is PushStatus {
  return Object.hasOwn(STATUS_ALERTS, value);
}

function isHostServiceEvent(value: string): value is HostServiceEvent {
  return Object.hasOwn(HOST_SERVICE_ALERTS, value);
}

/// 計入速率限制，回傳是否超過(固定一分鐘的視窗，一個 UPDATE 完成，避免同時的請求互相蓋掉計數)。
async function exceedsRateLimit(env: Env, keyHash: string, now: number): Promise<boolean> {
  const counted = await env.DB.prepare(
    `UPDATE push_pairings SET
       rate_count = CASE WHEN ? - rate_window_started_at >= ? THEN 1 ELSE rate_count + 1 END,
       rate_window_started_at = CASE WHEN ? - rate_window_started_at >= ? THEN ? ELSE rate_window_started_at END
     WHERE key_hash = ?
     RETURNING rate_count`,
  )
    .bind(now, PUSH_RATE_WINDOW_MS, now, PUSH_RATE_WINDOW_MS, now, keyHash)
    .first<{ rate_count: number }>();
  return (counted?.rate_count ?? 0) > PUSH_RATE_LIMIT;
}

/// POST /v1/push:Agent 狀態(需要你、完成、可能卡住、仍在等你)、主機服務事件或測試通知(#19)。
/// 回傳是否真的轉給 APNs 或入佇列(種類不在偏好內、事件送過、已過期時不轉)。
export async function sendPush(env: Env, request: Request): Promise<boolean> {
  const { push, expiresAtSeconds } = await readPushRequest(request);
  const keyHash = await pairingKeyHash(push.key);
  const now = Date.now();
  const pairing = await requirePairing(env, keyHash);
  // 不是錯誤:主機端不需要知道使用者的偏好。測試通知是使用者剛按下去的,不看種類偏好。
  let outgoing: PushRequest = push;
  // 帳號層級的種類(核准推播)不看配對的偏好;每日上限與速率限制照常計算。
  const alwaysDelivered = push.kind !== "test" && isAlwaysDelivered(kindOf(push));
  if (push.kind !== "test") {
    const kind = kindOf(push);
    if (!alwaysDelivered && !(await acceptsKind(env, pairing, kind))) {
      // 「完成」沒開,但工作超過門檻而且開了「長時間工作完成」:改送那一則(「完成」開著時照常送「完成」,不重複)。
      const isLongWork = push.kind === "status" && kind === KIND.done && (push.workSeconds ?? 0) >= LONG_WORK_SECONDS;
      if (!isLongWork || !(await acceptsKind(env, pairing, KIND.longWorkDone))) {
        return false;
      }
      outgoing = { ...push, longWork: true };
    }
  }
  if (expiresAtSeconds !== null && expiresAtSeconds * 1000 <= now) {
    return false;
  }
  // 預覽只在這組配對開著 `include_preview` 時才用;關著就當沒帶。
  const preview = pairing.include_preview === 1 && push.kind === "status" ? (push.preview ?? null) : null;
  if (pushQueueEnabled(env)) {
    // 入佇列前先做唯讀預檢,結果與直接送一致;消費端仍會冪等地登記與扣則數。
    if (await isAlreadyRegistered(env, outgoing, keyHash, pairing.member_id, now)) {
      return false;
    }
    if (await exceedsRateLimit(env, keyHash, now)) {
      throw rateLimited();
    }
    if (await hasReachedDailyLimit(env, pairing.member_id, now)) {
      await noticeDailyLimit(env, pairing, keyHash, await dailyLimit(env, pairing.member_id), utcDay(now));
      throw dailyLimitReached(now);
    }
    await enqueuePush(env, keyHash, await queuedBodyOf(env, outgoing, keyHash, preview), now, expiresAtSeconds === null ? undefined : expiresAtSeconds * 1000);
    return true;
  }
  const reservation = await reserveDedup(env, push, keyHash, pairing.member_id, now);
  if (reservation === null) {
    return false;
  }
  // 預留之後任何失敗都以例外結束,只在這裡統一還回去,重送才不會被當成送過。
  try {
    // 只有真的要送 APNs 的才計入,偏好或去重擋下的不會擠掉「需要你」。
    if (await exceedsRateLimit(env, keyHash, now)) {
      throw rateLimited();
    }
    const delivery = await deliverWithDailyLimit(env, pairing, keyHash, await apnsPayload(outgoing, keyHash, pairing.host_name, preview), now);
    switch (delivery.outcome) {
      case "sent":
        // 剛好是第 N 則:接著送一則「今日已達上限」通知(不計數、同一天只送一次)。
        if (delivery.reservedCount === delivery.limit) {
          await noticeDailyLimit(env, pairing, keyHash, delivery.limit, delivery.day);
        }
        return true;
      case "limit_reached":
        await noticeDailyLimit(env, pairing, keyHash, delivery.limit, delivery.day);
        throw dailyLimitReached(now);
      case "refused":
        if (delivery.tokenDead) {
          throw pairingRevoked();
        }
        throw new ApiError(502, "apns_failed", `Apple Push Notification service refused the notification (${delivery.reason || delivery.status}).`);
    }
  } catch (error) {
    await reservation.release();
    throw error;
  }
}

/// 佇列拿到的內容:不含配對密鑰;預覽(對話內容)不以明文進佇列,有預覽時換成加密的 `previewSealed`(#70)。
async function queuedBodyOf(env: Env, push: PushRequest, keyHash: string, preview: string | null): Promise<QueuedPushBody> {
  const { key: _key, ...keyless } = push;
  if (keyless.kind !== "status") {
    return keyless;
  }
  const { preview: _preview, ...status } = keyless;
  return preview === null ? status : { ...status, previewSealed: await sealPreview(env, keyHash, preview) };
}

function rateLimited(): ApiError {
  return new ApiError(429, "rate_limited", "Too many notifications. Try again in a minute.");
}

function dailyLimitReached(now: number): ApiError {
  return new ApiError(429, "daily_limit_reached", "Today's notification limit is reached. Try again after 00:00 UTC.", {
    "retry-after": `${Math.ceil((nextUtcMidnight(now) - now) / 1000)}`,
  });
}

/// 這則推播對應的種類代號。
export function kindOf(push: KeylessPush<StatusPush | HostServicePush | UsagePush | DeviceApprovalPush> | PresencePush): KindCode {
  if (push.kind === "presence") {
    return push.event;
  }
  if (push.kind === "device_approval") {
    return KIND.deviceApproval;
  }
  return push.kind === "host_service" ? KIND.hostService : push.kind === "usage" ? KIND.usageAlert : push.status;
}

/// 這組配對今天還沒通知過時回 true(一個 UPDATE 完成,只有一個請求拿得到)。
async function claimLimitNotice(env: Env, keyHash: string, day: string): Promise<boolean> {
  const claimed = await env.DB.prepare(
    "UPDATE push_pairings SET limit_notified_day = ? WHERE key_hash = ? AND (limit_notified_day IS NULL OR limit_notified_day <> ?) RETURNING key_hash",
  )
    .bind(day, keyHash, day)
    .first();
  return claimed !== null;
}

/// 「今日已達上限」:照這組配對的種類開關決定送不送(關著不登記),開著而且今天還沒通知過才送;不計入每日則數。
export async function noticeDailyLimit(env: Env, pairing: Pairing, keyHash: string, limit: number, day: string): Promise<void> {
  if ((await acceptsKind(env, pairing, KIND.dailyLimitReached)) && (await claimLimitNotice(env, keyHash, day))) {
    await sendLimitNotice(env, pairing, keyHash, limit);
  }
}

/// 「今日已達上限」通知:送到觸發的那支裝置;失敗不影響剛送出的那則推播。
async function sendLimitNotice(env: Env, pairing: Pairing, keyHash: string, limit: number): Promise<void> {
  try {
    await deliverToApns(env, pairing, limitNoticePayload(keyHash, limit, pairing.host_name));
  } catch {
    // 通知送不到不重試:今天已經標記過,不重複打擾。
  }
}

function limitNoticePayload(keyHash: string, limit: number, hostName: string | null): Record<string, unknown> {
  return {
    aps: {
      alert: {
        "title-loc-key": "Daily notification limit reached",
        "loc-key": "You've reached today's limit of %@ notifications. They'll resume at 00:00 UTC.",
        "loc-args": [String(limit)],
        ...subtitleOf(hostName),
      },
      sound: "default",
      "interruption-level": "active",
      "mutable-content": 1,
    },
    pairing: keyHash,
    event: KIND.dailyLimitReached,
  };
}

/// 去重登記:成功預留的推播在失敗時以 `release` 還回,重送才不會被當成送過。
export type Reservation = { release: () => Promise<void> };
const NO_DEDUP: Reservation = { release: async () => {} };

/// 依推播種類登記去重(用量通知以會員為單位、主機服務事件與佇列暫停以配對為單位);重複時回 null,不需要去重的種類回空登記。
/// 每個登記都是一個 INSERT／UPSERT 完成,同時到的重複請求只有一個拿得到。
export async function reserveDedup(env: Env, push: QueuedPushBody, keyHash: string, memberId: string, now: number): Promise<Reservation | null> {
  if (push.kind === "usage") {
    return reserveUsageAlert(env, memberId, push, now);
  }
  if (push.kind === "host_service") {
    return reserveHostServiceEvent(env, keyHash, memberId, push, now);
  }
  if (push.kind === "device_approval") {
    return reserveDeviceApproval(env, keyHash, memberId, now);
  }
  if (push.kind === "status" && push.status === KIND.queuePaused) {
    return reserveQueuePaused(env, keyHash, memberId, push.pane ?? "", now);
  }
  return NO_DEDUP;
}

/// `reserveDedup` 的唯讀版:這則推播現在是否已登記過(會被去重擋下);不寫入。
export async function isAlreadyRegistered(env: Env, push: QueuedPushBody, keyHash: string, memberId: string, now: number): Promise<boolean> {
  let found: unknown = null;
  if (push.kind === "usage") {
    found =
      push.group === null
        ? await env.DB.prepare("SELECT 1 FROM usage_alert_events WHERE member_id = ? AND agent = ? AND resets_at = ? AND threshold = ?")
            .bind(memberId, push.agent, push.resetsAt, push.threshold)
            .first()
        : await env.DB.prepare("SELECT 1 FROM usage_alert_group_events WHERE member_id = ? AND agent = ? AND model_group = ? AND resets_at = ? AND threshold = ?")
            .bind(memberId, push.agent, push.group, push.resetsAt, push.threshold)
            .first();
  } else if (push.kind === "host_service") {
    found = await env.DB.prepare("SELECT 1 FROM host_service_push_events WHERE key_hash = ? AND event = ? AND version = ? AND sent_at > ?")
      .bind(keyHash, push.event, push.version ?? "", now - HOST_SERVICE_DEDUP_MS)
      .first();
  } else if (push.kind === "device_approval") {
    found = await env.DB.prepare("SELECT 1 FROM device_approval_events WHERE key_hash = ? AND sent_at > ?").bind(keyHash, now - DEVICE_APPROVAL_DEDUP_MS).first();
  } else if (push.kind === "status" && push.status === KIND.queuePaused) {
    found = await env.DB.prepare("SELECT 1 FROM queue_paused_events WHERE key_hash = ? AND pane = ? AND sent_at > ?")
      .bind(keyHash, push.pane ?? "", now - QUEUE_PAUSED_DEDUP_MS)
      .first();
  }
  return found !== null;
}

/// 主機服務事件:24 小時內送過同一組 event＋version 時回 null。
async function reserveHostServiceEvent(env: Env, keyHash: string, memberId: string, push: KeylessPush<HostServicePush>, now: number): Promise<Reservation | null> {
  // 去重主鍵的 version:欄位 NOT NULL,沒帶版本存空字串。
  const version = push.version ?? "";
  const claimed = await env.DB.prepare(
    `INSERT INTO host_service_push_events (key_hash, member_id, event, version, sent_at) VALUES (?, ?, ?, ?, ?)
     ON CONFLICT (key_hash, event, version) DO UPDATE SET sent_at = excluded.sent_at
     WHERE host_service_push_events.sent_at <= ?
     RETURNING key_hash`,
  )
    .bind(keyHash, memberId, push.event, version, now, now - HOST_SERVICE_DEDUP_MS)
    .first();
  if (claimed === null) {
    return null;
  }
  return {
    release: async () => {
      await env.DB.prepare("DELETE FROM host_service_push_events WHERE key_hash = ? AND event = ? AND version = ?").bind(keyHash, push.event, version).run();
    },
  };
}

/// 用量通知:同一會員同一 agent、(群組)、週期、門檻送過時回 null(多組配對也只送一次);帶群組的記在 usage_alert_group_events。
async function reserveUsageAlert(env: Env, memberId: string, push: KeylessPush<UsagePush>, now: number): Promise<Reservation | null> {
  if (push.group !== null) {
    return reserveGroupedUsageAlert(env, memberId, push, push.group, now);
  }
  const claimed = await env.DB.prepare(
    `INSERT INTO usage_alert_events (member_id, agent, resets_at, threshold, sent_at) VALUES (?, ?, ?, ?, ?)
     ON CONFLICT (member_id, agent, resets_at, threshold) DO NOTHING RETURNING member_id`,
  )
    .bind(memberId, push.agent, push.resetsAt, push.threshold, now)
    .first();
  if (claimed === null) {
    return null;
  }
  return {
    release: async () => {
      await env.DB.prepare("DELETE FROM usage_alert_events WHERE member_id = ? AND agent = ? AND resets_at = ? AND threshold = ?")
        .bind(memberId, push.agent, push.resetsAt, push.threshold)
        .run();
    },
  };
}

async function reserveGroupedUsageAlert(env: Env, memberId: string, push: KeylessPush<UsagePush>, group: string, now: number): Promise<Reservation | null> {
  const claimed = await env.DB.prepare(
    `INSERT INTO usage_alert_group_events (member_id, agent, model_group, resets_at, threshold, sent_at) VALUES (?, ?, ?, ?, ?, ?)
     ON CONFLICT (member_id, agent, model_group, resets_at, threshold) DO NOTHING RETURNING member_id`,
  )
    .bind(memberId, push.agent, group, push.resetsAt, push.threshold, now)
    .first();
  if (claimed === null) {
    return null;
  }
  return {
    release: async () => {
      await env.DB.prepare("DELETE FROM usage_alert_group_events WHERE member_id = ? AND agent = ? AND model_group = ? AND resets_at = ? AND threshold = ?")
        .bind(memberId, push.agent, group, push.resetsAt, push.threshold)
        .run();
    },
  };
}

/// 新裝置核准:窗口內同一組配對送過時回 null。
async function reserveDeviceApproval(env: Env, keyHash: string, memberId: string, now: number): Promise<Reservation | null> {
  const claimed = await env.DB.prepare(
    `INSERT INTO device_approval_events (key_hash, member_id, sent_at) VALUES (?, ?, ?)
     ON CONFLICT (key_hash) DO UPDATE SET sent_at = excluded.sent_at
     WHERE device_approval_events.sent_at <= ?
     RETURNING key_hash`,
  )
    .bind(keyHash, memberId, now, now - DEVICE_APPROVAL_DEDUP_MS)
    .first();
  if (claimed === null) {
    return null;
  }
  return {
    release: async () => {
      await env.DB.prepare("DELETE FROM device_approval_events WHERE key_hash = ?").bind(keyHash).run();
    },
  };
}

/// 佇列暫停:窗口內同一組密鑰＋pane 送過時回 null。
async function reserveQueuePaused(env: Env, keyHash: string, memberId: string, pane: string, now: number): Promise<Reservation | null> {
  const claimed = await env.DB.prepare(
    `INSERT INTO queue_paused_events (key_hash, member_id, pane, sent_at) VALUES (?, ?, ?, ?)
     ON CONFLICT (key_hash, pane) DO UPDATE SET sent_at = excluded.sent_at
     WHERE queue_paused_events.sent_at <= ?
     RETURNING key_hash`,
  )
    .bind(keyHash, memberId, pane, now, now - QUEUE_PAUSED_DEDUP_MS)
    .first();
  if (claimed === null) {
    return null;
  }
  return {
    release: async () => {
      await env.DB.prepare("DELETE FROM queue_paused_events WHERE key_hash = ? AND pane = ?").bind(keyHash, pane).run();
    },
  };
}

const LONG_WORK_LOC_KEY = "An agent finished a long task.";
/// 帶 Agent 種類(`loc-args: [agent]`)時改用的 loc-key:`%@` 是 Agent 種類(例如 claude),由 app 的字串表與 Notification Service Extension 轉成顯示名稱。
const AGENT_LOC_KEYS: Record<string, string> = {
  "An agent needs you.": "%@ needs you.",
  "An agent finished.": "%@ finished.",
  "An agent may be stuck.": "%@ may be stuck.",
  "An agent is still waiting for you.": "%@ is still waiting for you.",
  [LONG_WORK_LOC_KEY]: "%@ finished a long task.",
};

/// 各狀態的固定內文(app 的字串表以 `loc-key` 翻譯)、通知類別與中斷等級。
/// 「需要你」「仍在等你」用 Time Sensitive;「完成」「可能卡住」用 active,專注模式下不打斷。
const STATUS_ALERTS: Record<PushStatus, { locKey: string; fallbackLocKey?: string; category: string; interruptionLevel: string }> = {
  [KIND.blocked]: { locKey: "An agent needs you.", category: "AGENT_BLOCKED", interruptionLevel: "time-sensitive" },
  [KIND.done]: { locKey: "An agent finished.", category: "AGENT_DONE", interruptionLevel: "active" },
  [KIND.stuck]: { locKey: "An agent may be stuck.", category: "AGENT_STUCK", interruptionLevel: "active" },
  [KIND.reminder]: { locKey: "An agent is still waiting for you.", category: "AGENT_REMINDER", interruptionLevel: "time-sensitive" },
  // 內文帶 Tab 名稱(`loc-args`);沒有 Tab 時用 `fallbackLocKey`(不含參數)。
  [KIND.queuePaused]: { locKey: "Queue paused in %@.", fallbackLocKey: "Queue paused.", category: "AGENT_QUEUE_PAUSED", interruptionLevel: "active" },
};

/// APNs payload 由後台組：標題是 workspace 名稱，內文依狀態固定。
/// 根層的 `pairing`(配對密鑰雜湊)與 `pane` 給 app 點通知時找主機與 Agent。
/// `preview`(#70)只用於「完成」「需要你」:放進 `alert.body`,`loc-key` 保留作為備援。
export async function apnsPayload(push: QueuedPushBody, keyHash: string, hostName: string | null = null, preview: string | null = null): Promise<Record<string, unknown>> {
  if (push.kind === "host_service") {
    return hostServicePayload(push, keyHash, hostName);
  }
  if (push.kind === "test") {
    return testPayload(push, keyHash);
  }
  if (push.kind === "presence") {
    return presencePayload(push.event, keyHash, hostName);
  }
  if (push.kind === "usage") {
    return usagePayload(push, keyHash, hostName);
  }
  if (push.kind === "device_approval") {
    return deviceApprovalPayload(keyHash, hostName);
  }
  const alert = push.longWork === true ? { ...STATUS_ALERTS.done, locKey: LONG_WORK_LOC_KEY } : STATUS_ALERTS[push.status];
  // 佇列暫停:標題只放 workspace,Tab 名稱以 loc-args 帶進內文;沒有 Tab 用後備字串;副標題只放主機名稱(版面不變)。
  // 其他狀態(#91):標題是 Tab 名稱(沒有就 workspace),副標題是「主機 · workspace」,內文 `loc-args` 帶 Agent 種類(舊訊息沒有 agent 就是 undefined,走不帶參數的 loc-key)。
  const agent = push.agent ?? null;
  const agentLocKey = AGENT_LOC_KEYS[alert.locKey];
  const body =
    alert.fallbackLocKey === undefined
      ? agent === null || agentLocKey === undefined
        ? { title: push.tab ?? push.workspace, "loc-key": alert.locKey }
        : { title: push.tab ?? push.workspace, "loc-key": agentLocKey, "loc-args": [agent] }
      : push.tab === null
        ? { title: push.workspace, "loc-key": alert.fallbackLocKey }
        : { title: push.workspace, "loc-key": alert.locKey, "loc-args": [push.tab] };
  const subtitle = alert.fallbackLocKey === undefined ? statusSubtitle(hostName, push.tab === null ? null : push.workspace) : subtitleOf(hostName);
  return {
    aps: {
      alert: { ...body, ...subtitle, ...(preview === null ? {} : { body: preview }) },
      // 讓 app 的 Notification Service Extension 能改寫通知;同一配對同一 workspace 的通知疊在一起(不含主機名稱與 tab)。
      "mutable-content": 1,
      "thread-id": await sha256Hex(`${keyHash}\n${push.workspace}`),
      sound: "default",
      "interruption-level": alert.interruptionLevel,
      // app 為各類別設了隱藏預覽時的通用文字(HIG:hiddenPreviewsBodyPlaceholder)。
      category: alert.category,
    },
    pairing: keyHash,
    ...(push.pane === null ? {} : { pane: push.pane }),
    status: push.status,
  };
}

/// status 推播的副標題:「主機 · workspace」;沒有主機名稱只放 workspace;`workspace` 為 null(標題已經是 workspace)時只放主機名稱。
function statusSubtitle(hostName: string | null, workspace: string | null): { subtitle?: string } {
  const parts = [hostName, workspace].filter((part): part is string => part !== null);
  return parts.length === 0 ? {} : { subtitle: parts.join(" · ") };
}

/// 測試通知:像真正的「需要你」(同樣 active、出聲),但標題與內文都說明是測試;文字由 app 的字串表以 `loc-key` 翻譯。
/// 有主機名稱時標題帶入(`title-loc-args`),沒有就用「Purrdr」。不帶 category、pane、version;點擊只開 app。
function testPayload(push: KeylessPush<TestPush>, keyHash: string): Record<string, unknown> {
  const title =
    push.hostName === null
      ? { "title-loc-key": "Test: Purrdr needs you" }
      : { "title-loc-key": "Test: %@ needs you", "title-loc-args": [push.hostName] };
  return {
    aps: {
      alert: { ...title, "loc-key": "This is a test. When an agent needs your reply or finishes, you'll get a notice like this." },
      sound: "default",
      "interruption-level": "active",
      "mutable-content": 1,
    },
    pairing: keyHash,
    event: "test",
  };
}

/// 新裝置核准:time-sensitive(安全相關提醒),通用句不帶驗證碼與新裝置名稱;根層 `pairing` 與 `event`,點擊路由由 app 依 `event` 處理,不帶 pane、status、category。
function deviceApprovalPayload(keyHash: string, hostName: string | null): Record<string, unknown> {
  return {
    aps: {
      alert: { "title-loc-key": "New device request", "loc-key": "A new device wants to join your host.", ...subtitleOf(hostName) },
      sound: "default",
      "interruption-level": "time-sensitive",
      "mutable-content": 1,
    },
    pairing: keyHash,
    event: KIND.deviceApproval,
  };
}

/// 方案用量通知:標題固定「Plan usage」,內文以 `loc-args` 帶 agent 顯示名與門檻百分比(內文裡的 %% 是字面的 %)。
/// 根層帶 `agent`、`threshold`,點擊開 app 的方案用量頁;不帶 category、pane、workspace。
function usagePayload(push: KeylessPush<UsagePush>, keyHash: string, hostName: string | null): Record<string, unknown> {
  return {
    aps: {
      alert: {
        "title-loc-key": "Plan usage",
        "loc-key": "Your %@ plan usage reached %@%%.",
        "loc-args": [USAGE_AGENTS[push.agent], String(push.threshold)],
        ...subtitleOf(hostName),
      },
      sound: "default",
      "interruption-level": "active",
      "mutable-content": 1,
    },
    pairing: keyHash,
    event: KIND.usageAlert,
    agent: push.agent,
    threshold: push.threshold,
    ...(push.group === null ? {} : { group: push.group }),
  };
}

/// 各主機服務事件的內文(app 的字串表以 `loc-key` 翻譯);「已更新」以 `loc-args` 帶入版本。
const HOST_SERVICE_ALERTS: Record<HostServiceEvent, { locKey: string; withVersion: boolean }> = {
  host_service_update_available: { locKey: "A host service update is available.", withVersion: false },
  host_service_updated: { locKey: "Host service updated to %@.", withVersion: true },
  host_service_update_rolled_back: { locKey: "Host service update failed and was rolled back.", withVersion: false },
};

/// 主機服務事件：標題固定「Host service」(不帶主機名稱或對話),passive 不出聲打斷。
function hostServicePayload(push: KeylessPush<HostServicePush>, keyHash: string, hostName: string | null): Record<string, unknown> {
  const alert = HOST_SERVICE_ALERTS[push.event];
  return {
    aps: {
      alert: { "title-loc-key": "Host service", "loc-key": alert.locKey, ...subtitleOf(hostName), ...(alert.withVersion ? { "loc-args": [push.version] } : {}) },
      "interruption-level": "passive",
      "mutable-content": 1,
      category: "HOST_SERVICE_EVENT",
    },
    pairing: keyHash,
    event: push.event,
    ...(push.version === null ? {} : { version: push.version }),
  };
}
