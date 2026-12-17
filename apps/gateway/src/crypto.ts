import { createCipheriv, createDecipheriv, randomBytes } from "node:crypto";

const IV_BYTES = 12;
const TAG_BYTES = 16;

export interface KeyCipher {
  /** base64(iv12 ‖ ciphertext ‖ tag16), a fresh random IV per call. */
  encrypt(plaintext: string): string;
  /** Throws when the input is truncated, tampered with, or was encrypted with another key. */
  decrypt(encoded: string): string;
}

/** AES-256-GCM; `hexKey` is 64 hex characters (32 bytes). */
export function createKeyCipher(hexKey: string): KeyCipher {
  const key = Buffer.from(hexKey, "hex");
  if (key.length !== 32) throw new Error("encryption key must be 32 bytes");
  return {
    encrypt(plaintext) {
      const iv = randomBytes(IV_BYTES);
      const cipher = createCipheriv("aes-256-gcm", key, iv);
      const body = Buffer.concat([cipher.update(plaintext, "utf8"), cipher.final()]);
      return Buffer.concat([iv, body, cipher.getAuthTag()]).toString("base64");
    },
    decrypt(encoded) {
      const raw = Buffer.from(encoded, "base64");
      if (raw.length < IV_BYTES + TAG_BYTES) throw new Error("ciphertext too short");
      const decipher = createDecipheriv("aes-256-gcm", key, raw.subarray(0, IV_BYTES));
      decipher.setAuthTag(raw.subarray(raw.length - TAG_BYTES));
      return Buffer.concat([decipher.update(raw.subarray(IV_BYTES, raw.length - TAG_BYTES)), decipher.final()]).toString("utf8");
    },
  };
}
