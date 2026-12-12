/// 中繼網址只收 `wss://` 加網域(可帶連接埠):中繼服務的連線路徑是 `/`,
/// 帶路徑(`/` 以外)、query、fragment 或帳密都不合規格,回 null。
export function normalizeRelayUrl(value: string): string | null {
  const raw = value.trim();
  if (!raw || raw.includes("?") || raw.includes("#")) {
    return null;
  }
  let url: URL;
  try {
    url = new URL(raw);
  } catch {
    return null;
  }
  if (url.protocol !== "wss:" || url.username !== "" || url.password !== "" || url.pathname !== "/" || url.host === "") {
    return null;
  }
  return `wss://${url.host}`;
}
