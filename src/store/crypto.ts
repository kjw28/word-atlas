/**
 * Client-side end-to-end encryption for GitHub Gist sync using native Web Crypto API.
 * - Cipher: AES-256-GCM (128-bit authentication tag)
 * - KDF: PBKDF2-HMAC-SHA256 (default 600,000 iterations, OWASP 2023+ recommendation)
 * - Salt: 16 random bytes via crypto.getRandomValues()
 * - IV: 12 random bytes per encryption via crypto.getRandomValues()
 * Zero third-party crypto dependencies.
 */

export const ENCRYPTED_ENVELOPE_VERSION = 2 as const;
export const DEFAULT_KDF_ITERATIONS = 600_000;
export const MIN_KDF_ITERATIONS = 100_000;
export const MAX_KDF_ITERATIONS = 2_000_000;
export const SALT_BYTES = 16;
export const IV_BYTES = 12;
export const GCM_TAG_BITS = 128;
export const GCM_TAG_BYTES = GCM_TAG_BITS / 8;
/** Cap ciphertext payload size (16 MiB decoded) to defend against memory exhaustion. */
export const MAX_CIPHERTEXT_BYTES = 16 * 1024 * 1024;
export const MAX_BASE64_LEN = Math.ceil((MAX_CIPHERTEXT_BYTES * 4) / 3) + 16;

export interface EncryptedSyncEnvelope {
  app: "word-atlas-sync";
  version: typeof ENCRYPTED_ENVELOPE_VERSION;
  encrypted: true;
  alg: "AES-256-GCM";
  kdf: "PBKDF2-HMAC-SHA256";
  iter: number;
  salt: string;
  iv: string;
  ct: string;
  updatedAt: number;
}

export type SyncCryptoErrorCode =
  | "CRYPTO_UNAVAILABLE"
  | "PASSPHRASE_REQUIRED"
  | "INVALID_ENVELOPE"
  | "UNSUPPORTED_VERSION"
  | "WRONG_PASSPHRASE_OR_TAMPERED";

export class SyncCryptoError extends Error {
  readonly code: SyncCryptoErrorCode;
  constructor(code: SyncCryptoErrorCode, message: string) {
    super(message);
    this.name = "SyncCryptoError";
    this.code = code;
  }
}

function getCrypto(): Crypto {
  const c = globalThis.crypto;
  if (!c || !c.subtle || typeof c.getRandomValues !== "function") {
    throw new SyncCryptoError(
      "CRYPTO_UNAVAILABLE",
      "当前浏览器环境不支持 Web Crypto API（需要 HTTPS 安全上下文）。",
    );
  }
  return c;
}

export function bytesToBase64(bytes: Uint8Array): string {
  // Chunked conversion avoids call-stack limits on large payloads.
  const CHUNK = 0x8000;
  let binary = "";
  for (let i = 0; i < bytes.length; i += CHUNK) {
    const slice = bytes.subarray(i, i + CHUNK);
    binary += String.fromCharCode(...slice);
  }
  return btoa(binary);
}

export function base64ToBytes(b64: string, maxLen = MAX_BASE64_LEN): Uint8Array {
  if (typeof b64 !== "string" || b64.length === 0 || b64.length > maxLen) {
    throw new SyncCryptoError("INVALID_ENVELOPE", "密文数据长度异常或超出安全限制。");
  }
  if (!/^[A-Za-z0-9+/]+={0,2}$/.test(b64) || b64.length % 4 !== 0) {
    throw new SyncCryptoError("INVALID_ENVELOPE", "密文 Base64 格式损坏。");
  }
  let binary: string;
  try {
    binary = atob(b64);
  } catch {
    throw new SyncCryptoError("INVALID_ENVELOPE", "密文 Base64 解码失败。");
  }
  const out = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i++) out[i] = binary.charCodeAt(i);
  return out;
}

export function isEncryptedEnvelope(obj: unknown): obj is EncryptedSyncEnvelope {
  return (
    typeof obj === "object" &&
    obj !== null &&
    (obj as Record<string, unknown>).app === "word-atlas-sync" &&
    (obj as Record<string, unknown>).encrypted === true
  );
}

/**
 * Strictly validate an encrypted Gist envelope before attempting KDF/decryption
 * to prevent malicious KDF iteration counts or oversized payloads from causing DoS.
 */
export function validateEncryptedEnvelope(obj: unknown): {
  envelope: EncryptedSyncEnvelope;
  salt: Uint8Array;
  iv: Uint8Array;
  ct: Uint8Array;
} {
  if (typeof obj !== "object" || obj === null) {
    throw new SyncCryptoError("INVALID_ENVELOPE", "云端加密数据格式无效。");
  }
  const r = obj as Record<string, unknown>;
  if (r.app !== "word-atlas-sync" || r.encrypted !== true) {
    throw new SyncCryptoError("INVALID_ENVELOPE", "不是有效的词光加密同步数据。");
  }
  if (r.version !== ENCRYPTED_ENVELOPE_VERSION) {
    throw new SyncCryptoError(
      "UNSUPPORTED_VERSION",
      `云端加密数据版本（v${String(r.version)}）不受当前客户端支持，请先升级词光到最新版本。`,
    );
  }
  if (r.alg !== "AES-256-GCM" || r.kdf !== "PBKDF2-HMAC-SHA256") {
    throw new SyncCryptoError("INVALID_ENVELOPE", "云端加密算法参数不受支持。");
  }
  if (
    typeof r.iter !== "number" ||
    !Number.isInteger(r.iter) ||
    r.iter < MIN_KDF_ITERATIONS ||
    r.iter > MAX_KDF_ITERATIONS
  ) {
    throw new SyncCryptoError(
      "INVALID_ENVELOPE",
      `云端密钥派生迭代参数超出安全允许范围（需在 ${MIN_KDF_ITERATIONS.toLocaleString()}–${MAX_KDF_ITERATIONS.toLocaleString()} 之间）。`,
    );
  }
  if (typeof r.salt !== "string" || typeof r.iv !== "string" || typeof r.ct !== "string") {
    throw new SyncCryptoError("INVALID_ENVELOPE", "云端密文缺少必要字段（salt / iv / ct）。");
  }
  const salt = base64ToBytes(r.salt, 64);
  if (salt.byteLength !== SALT_BYTES) {
    throw new SyncCryptoError("INVALID_ENVELOPE", "云端加密 Salt 长度不符合 16 字节规范。");
  }
  const iv = base64ToBytes(r.iv, 64);
  if (iv.byteLength !== IV_BYTES) {
    throw new SyncCryptoError("INVALID_ENVELOPE", "云端加密 IV 长度不符合 12 字节规范。");
  }
  const ct = base64ToBytes(r.ct, MAX_BASE64_LEN);
  if (ct.byteLength < GCM_TAG_BYTES || ct.byteLength > MAX_CIPHERTEXT_BYTES) {
    throw new SyncCryptoError("INVALID_ENVELOPE", "云端密文尺寸无效或超出安全上限。");
  }
  const updatedAt = typeof r.updatedAt === "number" && Number.isFinite(r.updatedAt) ? r.updatedAt : Date.now();
  return {
    envelope: {
      app: "word-atlas-sync",
      version: ENCRYPTED_ENVELOPE_VERSION,
      encrypted: true,
      alg: "AES-256-GCM",
      kdf: "PBKDF2-HMAC-SHA256",
      iter: r.iter,
      salt: r.salt,
      iv: r.iv,
      ct: r.ct,
      updatedAt,
    },
    salt,
    iv,
    ct,
  };
}

export async function deriveAesKey(
  passphrase: string,
  salt: Uint8Array,
  iterations = DEFAULT_KDF_ITERATIONS,
): Promise<CryptoKey> {
  const c = getCrypto();
  if (!passphrase) {
    throw new SyncCryptoError("PASSPHRASE_REQUIRED", "请先输入加密口令以解锁云端数据。");
  }
  const enc = new TextEncoder();
  const baseKey = await c.subtle.importKey("raw", enc.encode(passphrase), "PBKDF2", false, ["deriveKey"]);
  return c.subtle.deriveKey(
    {
      name: "PBKDF2",
      salt: salt as BufferSource,
      iterations,
      hash: "SHA-256",
    },
    baseKey,
    { name: "AES-GCM", length: 256 },
    false, // non-extractable key
    ["encrypt", "decrypt"],
  );
}

export async function encryptPayload(
  plaintextJson: string,
  passphrase: string,
  iterations = DEFAULT_KDF_ITERATIONS,
): Promise<EncryptedSyncEnvelope> {
  const c = getCrypto();
  if (!passphrase) {
    throw new SyncCryptoError("PASSPHRASE_REQUIRED", "加密同步需要设置非空加密口令。");
  }
  if (!Number.isInteger(iterations) || iterations < MIN_KDF_ITERATIONS || iterations > MAX_KDF_ITERATIONS) {
    throw new SyncCryptoError("INVALID_ENVELOPE", "KDF 迭代次数超出安全允许范围。");
  }
  const plainBytes = new TextEncoder().encode(plaintextJson);
  if (plainBytes.byteLength > MAX_CIPHERTEXT_BYTES - GCM_TAG_BYTES) {
    throw new SyncCryptoError("INVALID_ENVELOPE", "待加密数据超出安全尺寸限制。");
  }
  const salt = c.getRandomValues(new Uint8Array(SALT_BYTES));
  const iv = c.getRandomValues(new Uint8Array(IV_BYTES));
  const key = await deriveAesKey(passphrase, salt, iterations);
  const cipherBuf = await c.subtle.encrypt(
    { name: "AES-GCM", iv: iv as BufferSource, tagLength: GCM_TAG_BITS },
    key,
    plainBytes as BufferSource,
  );
  return {
    app: "word-atlas-sync",
    version: ENCRYPTED_ENVELOPE_VERSION,
    encrypted: true,
    alg: "AES-256-GCM",
    kdf: "PBKDF2-HMAC-SHA256",
    iter: iterations,
    salt: bytesToBase64(salt),
    iv: bytesToBase64(iv),
    ct: bytesToBase64(new Uint8Array(cipherBuf)),
    updatedAt: Date.now(),
  };
}

export async function decryptPayload(rawEnvelope: unknown, passphrase: string): Promise<string> {
  const c = getCrypto();
  const { envelope, salt, iv, ct } = validateEncryptedEnvelope(rawEnvelope);
  if (!passphrase) {
    throw new SyncCryptoError("PASSPHRASE_REQUIRED", "云端数据已加密，请输入加密口令后再同步。");
  }
  const key = await deriveAesKey(passphrase, salt, envelope.iter);
  try {
    const plainBuf = await c.subtle.decrypt(
      { name: "AES-GCM", iv: iv as BufferSource, tagLength: GCM_TAG_BITS },
      key,
      ct as BufferSource,
    );
    return new TextDecoder().decode(plainBuf);
  } catch {
    throw new SyncCryptoError(
      "WRONG_PASSPHRASE_OR_TAMPERED",
      "解密失败：加密口令不正确，或云端密文已被篡改/损坏。同步已中止，本地数据未被修改。",
    );
  }
}
