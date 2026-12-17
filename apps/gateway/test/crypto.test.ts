import { describe, expect, it } from "vitest";
import { createKeyCipher } from "../src/crypto.js";
import { HEX_KEY } from "./fakes.js";

describe("key cipher (AES-256-GCM)", () => {
  const cipher = createKeyCipher(HEX_KEY);

  it("round-trips a secret", () => {
    const secret = "sk-test-1234567890-ñ";
    expect(cipher.decrypt(cipher.encrypt(secret))).toBe(secret);
  });

  it("stores base64(iv12 ‖ ciphertext ‖ tag16) without the plaintext", () => {
    const out = cipher.encrypt("abc");
    const raw = Buffer.from(out, "base64");
    expect(raw.length).toBe(12 + 3 + 16);
    expect(out).toBe(raw.toString("base64"));
    expect(out).not.toContain("abc");
  });

  it("uses a different IV per encryption", () => {
    const a = cipher.encrypt("same");
    const b = cipher.encrypt("same");
    expect(a).not.toBe(b);
    expect(Buffer.from(a, "base64").subarray(0, 12)).not.toEqual(Buffer.from(b, "base64").subarray(0, 12));
  });

  it("fails to decrypt a tampered ciphertext, tag or IV", () => {
    const raw = Buffer.from(cipher.encrypt("secret-value"), "base64");
    for (const index of [0, 13, raw.length - 1]) {
      const bad = Buffer.from(raw);
      bad[index] = bad[index]! ^ 1;
      expect(() => cipher.decrypt(bad.toString("base64"))).toThrow();
    }
  });

  it("fails to decrypt with another key and on truncated input", () => {
    const other = createKeyCipher("ff".repeat(32));
    expect(() => other.decrypt(cipher.encrypt("x"))).toThrow();
    expect(() => cipher.decrypt("AAAA")).toThrow();
  });
});
