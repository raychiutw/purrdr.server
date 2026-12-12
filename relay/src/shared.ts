import { RelayError } from "./errors";

/// 64 位小寫 hex:app／主機金鑰、金鑰雜湊與房間 id 的格式。
export const HEX_64 = /^[0-9a-f]{64}$/;

export function toHex(bytes: Uint8Array): string {
  return [...bytes].map((byte) => byte.toString(16).padStart(2, "0")).join("");
}

export function fromHex(hex: string): Uint8Array<ArrayBuffer> {
  return new Uint8Array(hex.match(/../g)!.map((pair) => parseInt(pair, 16)));
}

/// 金鑰缺少、格式不對或不在房間清單內,一律同一個錯誤,不透露是哪一種。
export function unauthorized(): RelayError {
  return new RelayError(401, "relay_unauthorized", "The relay key is missing, invalid or not allowed.");
}
