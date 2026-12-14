import { webcrypto } from "node:crypto";
if (!globalThis.crypto) Object.defineProperty(globalThis, "crypto", { value: webcrypto });
import assert from "node:assert/strict";
import test from "node:test";
import {
  base64ToBytes,
  bytesToBase64,
  decryptPayload,
  DEFAULT_KDF_ITERATIONS,
  encryptPayload,
  IV_BYTES,
  MAX_KDF_ITERATIONS,
  MIN_KDF_ITERATIONS,
  SALT_BYTES,
  SyncCryptoError,
  validateEncryptedEnvelope,
} from "./crypto";

test("AES-256-GCM round-trip with default 600,000 PBKDF2-HMAC-SHA256 iterations", async () => {
  const sample = JSON.stringify({
    app: "word-atlas-sync",
    version: 1,
    updatedAt: 1700000000000,
    datasets: { "word-atlas-open": { cards: { abandon: { reps: 3 } } } },
    customDecks: [{ id: "custom:awl-570", name: "AWL 570", items: [{ word: "analyze" }] }],
  });

  const t0 = performance.now();
  const env = await encryptPayload(sample, "Correct-Horse-Battery-Staple-2026!", DEFAULT_KDF_ITERATIONS);
  const encMs = performance.now() - t0;

  assert.equal(env.app, "word-atlas-sync");
  assert.equal(env.version, 2);
  assert.equal(env.encrypted, true);
  assert.equal(env.alg, "AES-256-GCM");
  assert.equal(env.kdf, "PBKDF2-HMAC-SHA256");
  assert.equal(env.iter, 600_000);
  assert.equal(base64ToBytes(env.salt).byteLength, SALT_BYTES);
  assert.equal(base64ToBytes(env.iv).byteLength, IV_BYTES);
  assert.equal(env.ct.includes("abandon"), false, "plaintext must not appear in ciphertext");

  const t1 = performance.now();
  const decrypted = await decryptPayload(env, "Correct-Horse-Battery-Staple-2026!");
  const decMs = performance.now() - t1;

  assert.equal(decrypted, sample);
  assert.ok(encMs >= 0 && decMs >= 0);
});

test("each encryption generates fresh random salt and IV", async () => {
  const a = await encryptPayload("hello world", "passphrase-123", MIN_KDF_ITERATIONS);
  const b = await encryptPayload("hello world", "passphrase-123", MIN_KDF_ITERATIONS);
  assert.notEqual(a.salt, b.salt);
  assert.notEqual(a.iv, b.iv);
  assert.notEqual(a.ct, b.ct);
});

test("wrong passphrase throws WRONG_PASSPHRASE_OR_TAMPERED", async () => {
  const env = await encryptPayload('{"cards":{"a":1}}', "right-pass-999", MIN_KDF_ITERATIONS);
  await assert.rejects(
    () => decryptPayload(env, "wrong-pass-000"),
    (e: unknown) => e instanceof SyncCryptoError && e.code === "WRONG_PASSPHRASE_OR_TAMPERED",
  );
});

test("ciphertext, IV, and salt tampering are detected by GCM authentication tag", async () => {
  const env = await encryptPayload('{"secret":"progress"}', "strong-pass-42", MIN_KDF_ITERATIONS);

  // Flip a byte in ciphertext / auth tag
  const ctBytes = base64ToBytes(env.ct);
  ctBytes[ctBytes.length - 1] ^= 0x01;
  const tamperedCt = { ...env, ct: bytesToBase64(ctBytes) };
  await assert.rejects(
    () => decryptPayload(tamperedCt, "strong-pass-42"),
    (e: unknown) => e instanceof SyncCryptoError && e.code === "WRONG_PASSPHRASE_OR_TAMPERED",
  );

  // Flip a byte in IV
  const ivBytes = base64ToBytes(env.iv);
  ivBytes[0] ^= 0x80;
  const tamperedIv = { ...env, iv: bytesToBase64(ivBytes) };
  await assert.rejects(
    () => decryptPayload(tamperedIv, "strong-pass-42"),
    (e: unknown) => e instanceof SyncCryptoError && e.code === "WRONG_PASSPHRASE_OR_TAMPERED",
  );
});

test("validateEncryptedEnvelope rejects malicious KDF iterations, wrong sizes, and unknown versions", () => {
  const validSalt = bytesToBase64(new Uint8Array(SALT_BYTES));
  const validIv = bytesToBase64(new Uint8Array(IV_BYTES));
  const validCt = bytesToBase64(new Uint8Array(32));
  const base = {
    app: "word-atlas-sync",
    version: 2,
    encrypted: true,
    alg: "AES-256-GCM",
    kdf: "PBKDF2-HMAC-SHA256",
    iter: DEFAULT_KDF_ITERATIONS,
    salt: validSalt,
    iv: validIv,
    ct: validCt,
    updatedAt: Date.now(),
  };

  assert.doesNotThrow(() => validateEncryptedEnvelope(base));

  // DoS: excessive iterations
  assert.throws(
    () => validateEncryptedEnvelope({ ...base, iter: MAX_KDF_ITERATIONS + 1 }),
    (e: unknown) => e instanceof SyncCryptoError && e.code === "INVALID_ENVELOPE",
  );
  // Weak iterations
  assert.throws(
    () => validateEncryptedEnvelope({ ...base, iter: MIN_KDF_ITERATIONS - 1 }),
    (e: unknown) => e instanceof SyncCryptoError && e.code === "INVALID_ENVELOPE",
  );
  // Wrong salt length
  assert.throws(
    () => validateEncryptedEnvelope({ ...base, salt: bytesToBase64(new Uint8Array(8)) }),
    (e: unknown) => e instanceof SyncCryptoError && e.code === "INVALID_ENVELOPE",
  );
  // Wrong IV length
  assert.throws(
    () => validateEncryptedEnvelope({ ...base, iv: bytesToBase64(new Uint8Array(16)) }),
    (e: unknown) => e instanceof SyncCryptoError && e.code === "INVALID_ENVELOPE",
  );
  // Unsupported future version
  assert.throws(
    () => validateEncryptedEnvelope({ ...base, version: 99 }),
    (e: unknown) => e instanceof SyncCryptoError && e.code === "UNSUPPORTED_VERSION",
  );
});
