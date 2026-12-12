/// 新的匿名識別:16 個隨機位元組的小寫 hex(32 字元)。
export function newRelayAnonId(): string {
  return [...crypto.getRandomValues(new Uint8Array(16))].map((byte) => byte.toString(16).padStart(2, "0")).join("");
}
