/// 通知預覽(最後回覆的開頭,purrdr.server#70、purrdr.ios#953)進推播佇列時的加密。
///
/// 預覽是對話內容,不得以明文留在 Cloudflare Queues(訊息送出前、重試期間、進死信佇列後都會保留一段時間)。
/// 所以入佇列前以 AES-GCM 封起來,消費端送 APNs 前才解開;D1 與 log 從頭到尾沒有預覽。
/// 金鑰由 `ACCESS_TOKEN_SECRET` 以 HKDF-SHA256 加獨立標籤導出(網域分離,不新增 secret);以配對雜湊當 AAD,
/// 密文搬到別組配對就解不開。更換 `ACCESS_TOKEN_SECRET` 會讓排隊中的預覽解不開:消費端退回固定文字,通知照送。
/// 存成 base64(12 bytes IV ‖ 密文)。

const IV_LENGTH = 12;
const KEY_INFO = "purrdr-push-preview-v1";

async function deriveKey(env: Env): Promise<CryptoKey> {
  const secret = await crypto.subtle.importKey("raw", new TextEncoder().encode(env.ACCESS_TOKEN_SECRET), "HKDF", false, ["deriveKey"]);
  return crypto.subtle.deriveKey(
    { name: "HKDF", hash: "SHA-256", salt: new Uint8Array(), info: new TextEncoder().encode(KEY_INFO) },
    secret,
    { name: "AES-GCM", length: 256 },
    false,
    ["encrypt", "decrypt"],
  );
}

export async function sealPreview(env: Env, keyHash: string, preview: string): Promise<string> {
  const iv = crypto.getRandomValues(new Uint8Array(IV_LENGTH));
  const ciphertext = await crypto.subtle.encrypt(
    { name: "AES-GCM", iv, additionalData: new TextEncoder().encode(keyHash) },
    await deriveKey(env),
    new TextEncoder().encode(preview),
  );
  const sealed = new Uint8Array(IV_LENGTH + ciphertext.byteLength);
  sealed.set(iv);
  sealed.set(new Uint8Array(ciphertext), IV_LENGTH);
  return btoa(String.fromCharCode(...sealed));
}

/// 解不開(格式錯、被竄改、配對不符、金鑰換過)回 null,呼叫端退回固定文字。
export async function openPreview(env: Env, keyHash: string, sealed: string): Promise<string | null> {
  try {
    const bytes = Uint8Array.from(atob(sealed), (character) => character.charCodeAt(0));
    if (bytes.length <= IV_LENGTH) {
      return null;
    }
    const plaintext = await crypto.subtle.decrypt(
      { name: "AES-GCM", iv: bytes.slice(0, IV_LENGTH), additionalData: new TextEncoder().encode(keyHash) },
      await deriveKey(env),
      bytes.slice(IV_LENGTH),
    );
    return new TextDecoder().decode(plaintext);
  } catch {
    return null;
  }
}
