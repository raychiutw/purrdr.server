/// 中繼服務回給 client 的錯誤:形狀同後台(`{ error: { code, message } }`),app 與主機用同一套解析。
export class RelayError extends Error {
  constructor(
    readonly status: number,
    readonly code: string,
    message: string,
    readonly headers: Record<string, string> = {},
  ) {
    super(message);
  }
}

export function errorResponse(error: RelayError): Response {
  return Response.json({ error: { code: error.code, message: error.message } }, { status: error.status, headers: error.headers });
}
