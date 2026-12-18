import { describe, expect, it } from "vitest";
import { loadConfig } from "../src/config.js";

const BASE = {
  DATABASE_URL: "postgres://db",
  BRAIN_URL: "http://brain:8001",
  BRAIN_INTERNAL_TOKEN: "t",
  BETTER_AUTH_SECRET: "s",
  GOOGLE_CLIENT_ID: "id",
  GOOGLE_CLIENT_SECRET: "secret",
};

describe("loadConfig", () => {
  it("names every missing required variable", () => {
    expect(() => loadConfig({ DATABASE_URL: "postgres://db", BRAIN_URL: "http://b" })).toThrow(
      "Missing required env: BRAIN_INTERNAL_TOKEN, BETTER_AUTH_SECRET, GOOGLE_CLIENT_ID, GOOGLE_CLIENT_SECRET",
    );
  });

  it("uses the CORS origin as the auth base URL by default", () => {
    const config = loadConfig({ ...BASE, CORS_ORIGIN: "https://tubelore.example.com" });
    expect(config.corsOrigin).toBe("https://tubelore.example.com");
    expect(config.authBaseUrl).toBe("https://tubelore.example.com");
  });

  it("honors an explicit BETTER_AUTH_URL", () => {
    expect(loadConfig({ ...BASE, BETTER_AUTH_URL: "https://auth.example.com" }).authBaseUrl).toBe(
      "https://auth.example.com",
    );
  });

  it("keeps the previous defaults for port and CORS origin", () => {
    const config = loadConfig(BASE);
    expect(config.port).toBe(8080);
    expect(config.corsOrigin).toBe("http://localhost:5173");
    expect(config.authBaseUrl).toBe("http://localhost:5173");
  });

  it("defaults the daily limit to 20 and leaves BYOK disabled", () => {
    const config = loadConfig(BASE);
    expect(config.dailyMessageLimit).toBe(20);
    expect(config.byokEncryptionKey).toBeNull();
  });

  it("reads DAILY_MESSAGE_LIMIT", () => {
    expect(loadConfig({ ...BASE, DAILY_MESSAGE_LIMIT: "50" }).dailyMessageLimit).toBe(50);
  });

  for (const bad of ["0", "-3", "1.5", "abc", "20x", "99999999999"]) {
    it(`rejects DAILY_MESSAGE_LIMIT=${bad}`, () => {
      expect(() => loadConfig({ ...BASE, DAILY_MESSAGE_LIMIT: bad })).toThrow(
        "DAILY_MESSAGE_LIMIT must be a positive integer",
      );
    });
  }

  it("defaults SYNC_INTERVAL_HOURS to 24 and reads an override", () => {
    expect(loadConfig(BASE).syncIntervalHours).toBe(24);
    expect(loadConfig({ ...BASE, SYNC_INTERVAL_HOURS: "6" }).syncIntervalHours).toBe(6);
  });

  for (const bad of ["0", "-1", "1.5", "abc", "12h"]) {
    it(`rejects SYNC_INTERVAL_HOURS=${bad}`, () => {
      expect(() => loadConfig({ ...BASE, SYNC_INTERVAL_HOURS: bad })).toThrow(
        "SYNC_INTERVAL_HOURS must be a positive integer",
      );
    });
  }

  it("accepts a 64-hex BYOK_ENCRYPTION_KEY", () => {
    const key = "aB".repeat(32);
    expect(loadConfig({ ...BASE, BYOK_ENCRYPTION_KEY: key }).byokEncryptionKey).toBe(key);
  });

  for (const bad of ["abc", "zz".repeat(32), "aa".repeat(31), "aa".repeat(33)]) {
    it(`rejects a malformed BYOK_ENCRYPTION_KEY (${bad.length} chars) without echoing it`, () => {
      let message = "";
      try {
        loadConfig({ ...BASE, BYOK_ENCRYPTION_KEY: bad });
      } catch (err) {
        message = (err as Error).message;
      }
      expect(message).toBe("BYOK_ENCRYPTION_KEY must be exactly 64 hex characters (32 bytes)");
    });
  }
});
