import { ApiError, invalid, readJson, readLimitedJson, rejectUnknownFields, requireKey, requireString } from "./http";
import { AGENT_KIND, MAX_TAB_LENGTH, MAX_WORKSPACE_LENGTH, readOptionalLabel } from "./push";
import { pairingKeyHash, requirePairing } from "./pairing";
import type { ApnsPriority } from "./apns";
import { deliverLiveActivity } from "./push-delivery";
import { parseDeviceId } from "./tokens";

/// 合併的即時動態(#54、purrdr.ios#ADR-0004 更新):一個會員一張、最多 5 列;不排佇列、不扣每日則數(每次送最新完整狀態,見 `docs/backend.md`)。

export const MAX_ROWS = 5;
const STATES = ["waiting", "running", "done"] as const;
type AgentState = (typeof STATES)[number];
const STATE_RANK: Record<AgentState, number> = { waiting: 0, running: 1, done: 2 };
/// 各狀態從最後一次回報起多久過期(毫秒)。
export const EXPIRY_MS: Record<AgentState, number> = { running: 2 * 60 * 60_000, waiting: 24 * 60 * 60_000, done: 15 * 60_000 };

const IDENTIFIER = /^[A-Za-z0-9._:-]{1,64}$/;
const ACTIVITY_TOKEN = /^[0-9a-f]{64,200}$/;
const REPORT_FIELDS = new Set(["key", "agentId", "agent", "state", "approvalId", "workspace", "tab"]);
const TOKEN_FIELDS = new Set(["deviceId", "pushToken", "environment"]);
const LIST_FIELDS = new Set(["deviceId", "items"]);
const ITEM_FIELDS = new Set(["pairing", "agentId"]);
const PAIRING_HASH = /^[0-9a-f]{64}$/;
const MAX_REPORT_BODY_BYTES = 1024;
/// 每支裝置的清單最多幾筆。
export const MAX_LIST_ITEMS = 3;

type AgentRow = { key_hash: string; agent_id: string; agent: string; state: AgentState; approval_id: string | null; workspace: string | null; tab: string | null; updated_at: number; host_name: string | null };

/// 即時動態的一列(content-state):沒有標題與對話內容(`workspace`、`tab` 是使用者取的名稱,有才帶);`pairing` + `id` 讓 app 認出是哪台主機的哪個 Agent,`approvalId` 是核准卡識別。
type ActivityRow = { id: string; agent: string; state: AgentState; host: string | null; pairing: string; approvalId: string | null; updatedAt: number; workspace?: string; tab?: string };

/// 取出欄位並驗證格式,不符回 400。
function requireMatching(body: Record<string, unknown>, field: string, pattern: RegExp): string {
  const value = requireString(body, field);
  if (!pattern.test(value)) {
    throw invalid(`${field} is invalid.`);
  }
  return value;
}

/// POST /v1/live-activity:回傳有沒有推到至少一支裝置。
export async function reportAgentState(env: Env, request: Request): Promise<boolean> {
  const body = await readLimitedJson(request, MAX_REPORT_BODY_BYTES);
  rejectUnknownFields(body, REPORT_FIELDS);
  const key = requireKey(body);
  const agentId = requireMatching(body, "agentId", IDENTIFIER);
  const agent = requireMatching(body, "agent", AGENT_KIND);
  const state = requireString(body, "state");
  if (!(STATES as readonly string[]).includes(state)) {
    throw invalid("state must be waiting, running or done.");
  }
  const approvalId = body.approvalId === undefined || body.approvalId === null ? null : requireMatching(body, "approvalId", IDENTIFIER);

  // 名稱選填:沒帶、null、清理後是空的都當沒帶(存 NULL);不合格式的錯誤訊息不含名稱。
  const workspace = readOptionalLabel(body.workspace ?? undefined, "workspace", MAX_WORKSPACE_LENGTH);
  const tab = readOptionalLabel(body.tab ?? undefined, "tab", MAX_TAB_LENGTH);

  const keyHash = await pairingKeyHash(key);
  const pairing = await requirePairing(env, keyHash);
  const now = Date.now();
  await env.DB.prepare(
    `INSERT INTO live_activity_agents (key_hash, agent_id, member_id, agent, state, approval_id, updated_at, workspace, tab) VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9)
     ON CONFLICT (key_hash, agent_id) DO UPDATE SET agent = excluded.agent, state = excluded.state, approval_id = excluded.approval_id, updated_at = excluded.updated_at,
       workspace = excluded.workspace, tab = excluded.tab`,
  )
    .bind(keyHash, agentId, pairing.member_id, agent, state, state === "waiting" ? approvalId : null, now, workspace, tab)
    .run();
  return pushActivity(env, pairing.member_id, now, state === "waiting" ? "10" : "5", [{ keyHash, agentId }]);
}

/// PUT /v1/members/me/live-activity-token:註冊這支裝置的 Live Activity 推播權杖(每支裝置一個,再送是更新)。
export async function registerActivityToken(env: Env, memberId: string, request: Request): Promise<void> {
  const body = await readJson(request);
  rejectUnknownFields(body, TOKEN_FIELDS);
  const deviceId = parseDeviceId(requireString(body, "deviceId"));
  if (deviceId === undefined) {
    throw invalid("Missing field: deviceId.");
  }
  const pushToken = requireString(body, "pushToken").toLowerCase();
  const environment = requireString(body, "environment");
  if (!ACTIVITY_TOKEN.test(pushToken)) {
    throw invalid("pushToken must be hex.");
  }
  if (environment !== "production" && environment !== "sandbox") {
    throw invalid("environment must be production or sandbox.");
  }
  const device = await env.DB.prepare("SELECT 1 FROM devices WHERE id = ? AND member_id = ? AND revoked_at IS NULL").bind(deviceId, memberId).first();
  if (device === null) {
    throw new ApiError(404, "device_not_found", "This device isn't registered.");
  }
  await env.DB.prepare(
    `INSERT INTO live_activity_tokens (device_id, member_id, token, environment, updated_at) VALUES (?1, ?2, ?3, ?4, ?5)
     ON CONFLICT (device_id) DO UPDATE SET token = excluded.token, environment = excluded.environment, updated_at = excluded.updated_at`,
  )
    .bind(deviceId, memberId, pushToken, environment, Date.now())
    .run();
}

/// DELETE /v1/members/me/live-activity-token?deviceId=:移除(登出或關閉即時動態);不存在也算成功。
export async function removeActivityToken(env: Env, memberId: string, deviceId: string | null): Promise<void> {
  const normalized = parseDeviceId(deviceId ?? undefined);
  if (normalized === undefined) {
    throw invalid("Missing query parameter: deviceId.");
  }
  // 這支裝置的清單一併清掉(回到沒送過清單的狀態);項目連鎖刪除。
  await env.DB.batch([
    env.DB.prepare("DELETE FROM live_activity_tokens WHERE device_id = ? AND member_id = ?").bind(normalized, memberId),
    env.DB.prepare("DELETE FROM live_activity_lists WHERE device_id = ? AND member_id = ?").bind(normalized, memberId),
  ]);
}

/// PUT /v1/members/me/live-activity-list:這支裝置要顯示的項目(整份取代,最多 3 筆,重複的去重保留第一次);空陣列 = 這支裝置沒有卡片。
/// 存好後立刻對這支裝置推一次(清單內有有效列是 update,否則是 end)。
export async function putActivityList(env: Env, memberId: string, request: Request): Promise<void> {
  const body = await readJson(request);
  rejectUnknownFields(body, LIST_FIELDS);
  const deviceId = parseDeviceId(requireString(body, "deviceId"));
  if (deviceId === undefined) {
    throw invalid("Missing field: deviceId.");
  }
  if (!Array.isArray(body.items)) {
    throw invalid("items must be an array.");
  }
  if (body.items.length > MAX_LIST_ITEMS) {
    throw new ApiError(400, "live_activity_list_too_long", `items can have at most ${MAX_LIST_ITEMS} entries.`);
  }
  const items: Array<{ keyHash: string; agentId: string }> = [];
  const seen = new Set<string>();
  for (const raw of body.items as unknown[]) {
    if (typeof raw !== "object" || raw === null || Array.isArray(raw)) {
      throw invalid("Each item must be an object.");
    }
    const entry = raw as Record<string, unknown>;
    rejectUnknownFields(entry, ITEM_FIELDS);
    const keyHash = requireMatching(entry, "pairing", PAIRING_HASH);
    const agentId = requireMatching(entry, "agentId", IDENTIFIER);
    if (!seen.has(itemId(keyHash, agentId))) {
      seen.add(itemId(keyHash, agentId));
      items.push({ keyHash, agentId });
    }
  }
  const device = await env.DB.prepare("SELECT 1 FROM devices WHERE id = ? AND member_id = ? AND revoked_at IS NULL").bind(deviceId, memberId).first();
  if (device === null) {
    throw new ApiError(404, "device_not_found", "This device isn't registered.");
  }
  for (const keyHash of new Set(items.map((item) => item.keyHash))) {
    const owned = await env.DB.prepare("SELECT 1 FROM push_pairings WHERE key_hash = ? AND member_id = ?").bind(keyHash, memberId).first();
    if (owned === null) {
      throw new ApiError(404, "pairing_not_found", "This pairing isn't registered.");
    }
  }
  const now = Date.now();
  try {
    await writeList(env, memberId, deviceId, items, now);
  } catch (error) {
    // 檢查與寫入之間配對被撤銷:FK 失敗,對應成 404 而不是 500。
    if (error instanceof Error && /FOREIGN KEY/i.test(error.message)) {
      throw new ApiError(404, "pairing_not_found", "This pairing isn't registered.");
    }
    throw error;
  }
  await pushActivity(env, memberId, now, "5", [], deviceId);
}

async function writeList(env: Env, memberId: string, deviceId: string, items: Array<{ keyHash: string; agentId: string }>, now: number): Promise<void> {
  await env.DB.batch([
    env.DB.prepare("DELETE FROM live_activity_lists WHERE device_id = ?").bind(deviceId),
    env.DB.prepare("INSERT INTO live_activity_lists (device_id, member_id, updated_at) VALUES (?, ?, ?)").bind(deviceId, memberId, now),
    ...items.map((item, position) =>
      env.DB.prepare("INSERT INTO live_activity_list_items (device_id, position, key_hash, agent_id, member_id) VALUES (?, ?, ?, ?, ?)").bind(deviceId, position, item.keyHash, item.agentId, memberId),
    ),
  ]);
}

/// 排程:清掉過期的列,有變動的會員推出更新(全部過期就結束)。有清單的裝置只在清單內有項目被清掉時才推。
export async function sweepExpiredActivities(env: Env): Promise<void> {
  const now = Date.now();
  const { results } = await env.DB.prepare(`SELECT DISTINCT member_id FROM live_activity_agents WHERE ${EXPIRED_SQL}`)
    .bind(now - EXPIRY_MS.running, now - EXPIRY_MS.waiting, now - EXPIRY_MS.done)
    .all<{ member_id: string }>();
  for (const { member_id: memberId } of results) {
    await pushActivity(env, memberId, now, "5", []);
  }
}

/// 撤銷配對會連鎖刪掉 Agent 列與清單項目,所以要在刪除前記下受影響的裝置,刪除後再推。
/// `deviceIds`:清單內有這些配對項目的裝置(清單被連鎖清掉後可能變空,要推剩下的或 end);`auto`:有 Agent 列被清掉(沒清單的裝置要更新)。
export type RevokeScope = { deviceIds: string[]; auto: boolean };

/// 撤銷配對前呼叫:找出這個會員受影響的裝置。
export async function activityScopeOfPairings(env: Env, memberId: string, keyHashes: string[]): Promise<RevokeScope> {
  if (keyHashes.length === 0) {
    return { deviceIds: [], auto: false };
  }
  const marks = keyHashes.map(() => "?").join(", ");
  const { results: devices } = await env.DB.prepare(`SELECT DISTINCT device_id FROM live_activity_list_items WHERE member_id = ? AND key_hash IN (${marks})`)
    .bind(memberId, ...keyHashes)
    .all<{ device_id: string }>();
  const agent = await env.DB.prepare(`SELECT 1 FROM live_activity_agents WHERE member_id = ? AND key_hash IN (${marks}) LIMIT 1`)
    .bind(memberId, ...keyHashes)
    .first();
  return { deviceIds: devices.map((row) => row.device_id), auto: agent !== null };
}

/// 撤銷配對後呼叫:對受影響的裝置推更新(剩下的列,沒有就 end)。
export async function refreshAfterRevoke(env: Env, memberId: string, scope: RevokeScope): Promise<void> {
  if (scope.deviceIds.length === 0 && !scope.auto) {
    return;
  }
  await pushActivity(env, memberId, Date.now(), "5", [], undefined, scope);
}

/// `updated_at` 已到期的條件;參數依序是 running、waiting、done 的截止時間(含)。
const EXPIRED_SQL = "((state = 'running' AND updated_at <= ?1) OR (state = 'waiting' AND updated_at <= ?2) OR (state = 'done' AND updated_at <= ?3))";

/// 清單項目的識別(配對雜湊 + Agent id)。
const itemId = (keyHash: string, agentId: string): string => `${keyHash}/${agentId}`;

/// 清掉這個會員過期的列、合成目前的內容、推給他的權杖;沒有權杖時只清不推。
/// - 沒送過清單的裝置:自動挑選(最多 5 列),每次都推。
/// - 有清單的裝置:只合成清單內的項目;`changed`(這次回報的、被清掉的 Agent)與清單無關時不推;空清單不推(結束只在送出清單時做)。
/// - `onlyDeviceId`(送出清單時用):這支裝置不論有沒有變動都推;其他裝置只在這次清掉了過期列且受影響時才推。
async function pushActivity(
  env: Env,
  memberId: string,
  now: number,
  priority: ApnsPriority,
  changed: Array<{ keyHash: string; agentId: string }>,
  onlyDeviceId?: string,
  refresh?: RevokeScope,
): Promise<boolean> {
  const { results: expired } = await env.DB.prepare(`DELETE FROM live_activity_agents WHERE member_id = ?4 AND ${EXPIRED_SQL} RETURNING key_hash, agent_id`)
    .bind(now - EXPIRY_MS.running, now - EXPIRY_MS.waiting, now - EXPIRY_MS.done, memberId)
    .all<{ key_hash: string; agent_id: string }>();
  const changedIds = new Set([...changed.map((item) => itemId(item.keyHash, item.agentId)), ...expired.map((row) => itemId(row.key_hash, row.agent_id))]);
  const { results: agents } = await env.DB.prepare(
    `SELECT a.key_hash, a.agent_id, a.agent, a.state, a.approval_id, a.workspace, a.tab, a.updated_at, p.host_name
     FROM live_activity_agents a JOIN push_pairings p ON p.key_hash = a.key_hash WHERE a.member_id = ?`,
  )
    .bind(memberId)
    .all<AgentRow>();
  const { results: tokens } = await env.DB.prepare("SELECT device_id, token, environment FROM live_activity_tokens WHERE member_id = ?")
    .bind(memberId)
    .all<{ device_id: string; token: string; environment: "production" | "sandbox" }>();
  if (tokens.length === 0) {
    return false;
  }
  const lists = await loadLists(env, memberId);
  let autoPayload: Record<string, unknown> | undefined;
  let delivered = false;
  for (const token of tokens) {
    const isTarget = onlyDeviceId !== undefined && token.device_id === onlyDeviceId;
    // 送出清單時順手清掉過期列:目標裝置一定推;其他裝置只在受影響時才推(沒清單的看有沒有清掉列,有清單的看清單內有沒有被清掉的項目)。
    if (onlyDeviceId !== undefined && !isTarget && expired.length === 0) {
      continue;
    }
    const list = lists.get(token.device_id);
    if (refresh !== undefined && !(list === undefined ? refresh.auto : refresh.deviceIds.includes(token.device_id))) {
      continue;
    }
    let payload: Record<string, unknown>;
    if (list === undefined) {
      autoPayload ??= composePayload(agents, now);
      payload = autoPayload;
    } else {
      if (!isTarget && refresh === undefined && !list.some((id) => changedIds.has(id))) {
        continue;
      }
      const wanted = new Set(list);
      payload = composePayload(
        agents.filter((row) => wanted.has(itemId(row.key_hash, row.agent_id))),
        now,
      );
    }
    const sent = await deliverLiveActivity(env, { deviceId: token.device_id, device_token: token.token, environment: token.environment }, payload, priority);
    delivered = delivered || sent;
  }
  return delivered;
}

/// 這個會員每支「送過清單」的裝置的項目識別(空清單是空陣列);沒送過清單的裝置不在表裡。
async function loadLists(env: Env, memberId: string): Promise<Map<string, string[]>> {
  const lists = new Map<string, string[]>();
  const { results: heads } = await env.DB.prepare("SELECT device_id FROM live_activity_lists WHERE member_id = ?").bind(memberId).all<{ device_id: string }>();
  for (const { device_id: deviceId } of heads) {
    lists.set(deviceId, []);
  }
  const { results: items } = await env.DB.prepare("SELECT device_id, key_hash, agent_id FROM live_activity_list_items WHERE member_id = ? ORDER BY position")
    .bind(memberId)
    .all<{ device_id: string; key_hash: string; agent_id: string }>();
  for (const item of items) {
    lists.get(item.device_id)?.push(itemId(item.key_hash, item.agent_id));
  }
  return lists;
}

/// 合成 APNs payload:有列是 `update`,沒有列是 `end`。`timestamp`、`stale-date`、`dismissal-date` 是 Unix 秒。
function composePayload(agents: AgentRow[], now: number): Record<string, unknown> {
  const seconds = Math.floor(now / 1000);
  if (agents.length === 0) {
    return { aps: { timestamp: seconds, event: "end", "dismissal-date": seconds, "content-state": { rows: [], hidden: 0, needsYou: 0 } } };
  }
  const ordered = [...agents].sort(
    (left, right) => STATE_RANK[left.state] - STATE_RANK[right.state] || right.updated_at - left.updated_at || left.agent_id.localeCompare(right.agent_id),
  );
  const shown = ordered.slice(0, MAX_ROWS);
  const rows: ActivityRow[] = shown.map((row) => ({
    id: row.agent_id,
    agent: row.agent,
    state: row.state,
    host: row.host_name,
    pairing: row.key_hash,
    approvalId: row.approval_id,
    updatedAt: Math.floor(row.updated_at / 1000),
    ...(row.workspace === null ? {} : { workspace: row.workspace }),
    ...(row.tab === null ? {} : { tab: row.tab }),
  }));
  const staleDate = Math.floor(Math.min(...shown.map((row) => row.updated_at + EXPIRY_MS[row.state])) / 1000);
  return {
    aps: {
      timestamp: seconds,
      event: "update",
      "stale-date": staleDate,
      "content-state": { rows, hidden: ordered.length - shown.length, needsYou: agents.filter((row) => row.state === "waiting").length },
    },
  };
}
