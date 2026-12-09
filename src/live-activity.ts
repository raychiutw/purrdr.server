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
const MAX_REPORT_BODY_BYTES = 1024;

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
  return pushActivity(env, pairing.member_id, now, state === "waiting" ? "10" : "5");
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
  await env.DB.prepare("DELETE FROM live_activity_tokens WHERE device_id = ? AND member_id = ?").bind(normalized, memberId).run();
}

/// 排程:清掉過期的列,有變動的會員推出更新(全部過期就結束)。
export async function sweepExpiredActivities(env: Env): Promise<void> {
  const now = Date.now();
  const { results } = await env.DB.prepare(`SELECT DISTINCT member_id FROM live_activity_agents WHERE ${EXPIRED_SQL}`)
    .bind(now - EXPIRY_MS.running, now - EXPIRY_MS.waiting, now - EXPIRY_MS.done)
    .all<{ member_id: string }>();
  for (const { member_id: memberId } of results) {
    await pushActivity(env, memberId, now, "5");
  }
}

/// `updated_at` 已到期的條件;參數依序是 running、waiting、done 的截止時間(含)。
const EXPIRED_SQL = "((state = 'running' AND updated_at <= ?1) OR (state = 'waiting' AND updated_at <= ?2) OR (state = 'done' AND updated_at <= ?3))";

/// 清掉這個會員過期的列、合成目前的內容、推給他所有的權杖;沒有權杖時只清不推。
async function pushActivity(env: Env, memberId: string, now: number, priority: ApnsPriority): Promise<boolean> {
  await env.DB.prepare(`DELETE FROM live_activity_agents WHERE member_id = ?4 AND ${EXPIRED_SQL}`)
    .bind(now - EXPIRY_MS.running, now - EXPIRY_MS.waiting, now - EXPIRY_MS.done, memberId)
    .run();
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
  const payload = composePayload(agents, now);
  let delivered = false;
  for (const token of tokens) {
    const sent = await deliverLiveActivity(env, { deviceId: token.device_id, device_token: token.token, environment: token.environment }, payload, priority);
    delivered = delivered || sent;
  }
  return delivered;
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
