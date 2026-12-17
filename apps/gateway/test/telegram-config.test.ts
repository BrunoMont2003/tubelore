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
const TG = { TELEGRAM_BOT_TOKEN: "123456:AA-bb_CC", TELEGRAM_BOT_USERNAME: "tubelore_bot", TELEGRAM_WEBHOOK_SECRET: "abc_DEF-123" };

describe("Telegram config", () => {
  it("is disabled when none of the variables is set (or all are empty)", () => {
    expect(loadConfig(BASE).telegram).toBeNull();
    expect(loadConfig({ ...BASE, TELEGRAM_BOT_TOKEN: "", TELEGRAM_BOT_USERNAME: "", TELEGRAM_WEBHOOK_SECRET: "" }).telegram).toBeNull();
  });

  it("is enabled when all three are valid", () => {
    expect(loadConfig({ ...BASE, ...TG }).telegram).toEqual({
      botToken: "123456:AA-bb_CC",
      botUsername: "tubelore_bot",
      webhookSecret: "abc_DEF-123",
    });
  });

  it.each(Object.keys(TG))("fails at startup when only %s is missing, naming it", (missing) => {
    const env = { ...BASE, ...TG, [missing]: undefined };
    expect(() => loadConfig(env)).toThrow(missing);
    expect(() => loadConfig(env)).toThrow("all of TELEGRAM_BOT_TOKEN, TELEGRAM_BOT_USERNAME and TELEGRAM_WEBHOOK_SECRET");
  });

  it("fails with a single variable set", () => {
    expect(() => loadConfig({ ...BASE, TELEGRAM_BOT_TOKEN: TG.TELEGRAM_BOT_TOKEN })).toThrow("TELEGRAM_BOT_USERNAME, TELEGRAM_WEBHOOK_SECRET");
  });

  it.each([
    ["TELEGRAM_WEBHOOK_SECRET", "has space", "TELEGRAM_WEBHOOK_SECRET must be 1-256 characters of A-Z, a-z, 0-9, _ and -"],
    ["TELEGRAM_WEBHOOK_SECRET", "x".repeat(257), "TELEGRAM_WEBHOOK_SECRET must be 1-256 characters"],
    ["TELEGRAM_BOT_USERNAME", "@tubelore_bot", "TELEGRAM_BOT_USERNAME must be the bot username without @"],
    ["TELEGRAM_BOT_USERNAME", "bad name", "TELEGRAM_BOT_USERNAME must be the bot username without @"],
    ["TELEGRAM_BOT_TOKEN", "not-a-token", "TELEGRAM_BOT_TOKEN is not a valid bot token"],
  ])("rejects an invalid %s without echoing its value", (key, value, message) => {
    let error: Error | undefined;
    try {
      loadConfig({ ...BASE, ...TG, [key]: value });
    } catch (e) {
      error = e as Error;
    }
    expect(error?.message).toContain(message);
    expect(error?.message).not.toContain(value.length > 3 ? value : "\u0000");
  });

  it("accepts a 256-character secret", () => {
    expect(loadConfig({ ...BASE, ...TG, TELEGRAM_WEBHOOK_SECRET: "x".repeat(256) }).telegram?.webhookSecret).toHaveLength(256);
  });
});
