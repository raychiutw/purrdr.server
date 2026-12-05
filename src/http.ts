/// 錯誤一律回 `{ "error": { "code", "message" } }`;`code` 是給 app 判斷的穩定字串，`message` 只給人看。
export class ApiError extends Error {
  constructor(
    readonly status: number,
    readonly code: string,
    message: string,
    /** 額外的回應 header(例如 429 的 `retry-after`)。 */
    readonly headers: Record<string, string> = {},
    /** 額外的結構化內容(例如合併確認的摘要),放在回應的 `error.details`。 */
    readonly details?: unknown,
  ) {
    super(message);
  }
}

export function json(body: unknown, status = 200, headers: Record<string, string> = {}): Response {
  return Response.json(body, { status, headers: { ...headers, "cache-control": "no-store" } });
}

export function errorResponse(error: ApiError): Response {
  const body = { code: error.code, message: error.message, ...(error.details === undefined ? {} : { details: error.details }) };
  return json({ error: body }, error.status, error.headers);
}

/// 讀 JSON body,並確認是物件。
export async function readJson(request: Request): Promise<Record<string, unknown>> {
  return parseJsonObject(await request.text());
}

function parseJsonObject(text: string): Record<string, unknown> {
  let body: unknown;
  try {
    body = JSON.parse(text);
  } catch {
    throw new ApiError(400, "invalid_request", "Request body must be JSON.");
  }
  if (typeof body !== "object" || body === null || Array.isArray(body)) {
    throw new ApiError(400, "invalid_request", "Request body must be a JSON object.");
  }
  return body as Record<string, unknown>;
}

export function requireString(body: Record<string, unknown>, field: string): string {
  const value = body[field];
  if (typeof value !== "string" || value.length === 0) {
    throw new ApiError(400, "invalid_request", `Missing field: ${field}.`);
  }
  return value;
}

/// 選填的布林欄位:沒帶回 undefined,帶了但不是布林回 400。
export function readOptionalBoolean(value: unknown, field: string): boolean | undefined {
  if (value === undefined) {
    return undefined;
  }
  if (typeof value !== "boolean") {
    throw invalid(`${field} must be a boolean.`);
  }
  return value;
}

export function optionalString(body: Record<string, unknown>, field: string): string | undefined {
  const value = body[field];
  if (value === undefined || value === null) {
    return undefined;
  }
  if (typeof value !== "string") {
    throw new ApiError(400, "invalid_request", `Field ${field} must be a string.`);
  }
  return value;
}

/// 64 位小寫 hex(配對密鑰與其雜湊)。
export const HEX_64 = /^[0-9a-f]{64}$/;

/// 讀有大小上限的 JSON 物件 body;超過上限回 413。
export async function readLimitedJson(request: Request, maxBytes: number): Promise<Record<string, unknown>> {
  const text = await request.text();
  if (new TextEncoder().encode(text).length > maxBytes) {
    throw new ApiError(413, "invalid_request", "Request body is too large.");
  }
  return parseJsonObject(text);
}

/// 有不在白名單的欄位就回 400(外掛不能多帶欄位,例如對話內容)。
export function rejectUnknownFields(body: Record<string, unknown>, allowed: ReadonlySet<string>): void {
  for (const field of Object.keys(body)) {
    if (!allowed.has(field)) {
      throw invalid(`Unknown field: ${field}.`);
    }
  }
}

/// 取出並驗證配對密鑰欄位 `key`。
export function requireKey(body: Record<string, unknown>): string {
  const key = requireString(body, "key");
  if (!HEX_64.test(key)) {
    throw invalid("key must be 64 lowercase hex characters.");
  }
  return key;
}

/// 請求內容不合法:400 `invalid_request`。
export function invalid(message: string): ApiError {
  return new ApiError(400, "invalid_request", message);
}
