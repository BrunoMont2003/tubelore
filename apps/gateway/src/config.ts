export interface Config {
  databaseUrl: string;
  brainUrl: string;
  brainToken: string;
  port: number;
  corsOrigin: string;
  /** Public origin of the app (where the browser loads it); Google redirects back here. */
  authBaseUrl: string;
  authSecret: string;
  googleClientId: string;
  googleClientSecret: string;
  /** Free questions per user and UTC day on the owner's LLM key. */
  dailyMessageLimit: number;
  /** Hours between automatic source checks; mirrors the worker's SYNC_INTERVAL_HOURS. */
  syncIntervalHours: number;
  /** 64 hex chars (32 bytes); null disables bring-your-own-key. */
  byokEncryptionKey: string | null;
  /** Null when none of the TELEGRAM_* variables is set: the bot is disabled. */
  telegram: TelegramConfig | null;
}

export interface TelegramConfig {
  botToken: string;
  /** Without the leading @. */
  botUsername: string;
  webhookSecret: string;
}

const REQUIRED = [
  "DATABASE_URL",
  "BRAIN_URL",
  "BRAIN_INTERNAL_TOKEN",
  "BETTER_AUTH_SECRET",
  "GOOGLE_CLIENT_ID",
  "GOOGLE_CLIENT_SECRET",
] as const;

const MAX_INT32 = 2_147_483_647;

function parseDailyLimit(raw: string | undefined): number {
  if (raw === undefined || raw === "") return 20;
  const n = /^\d+$/.test(raw) ? Number(raw) : NaN;
  if (!Number.isSafeInteger(n) || n < 1 || n > MAX_INT32) throw new Error("DAILY_MESSAGE_LIMIT must be a positive integer");
  return n;
}

function parseSyncInterval(raw: string | undefined): number {
  if (raw === undefined || raw === "") return 24;
  const n = /^\d+$/.test(raw) ? Number(raw) : NaN;
  if (!Number.isSafeInteger(n) || n < 1 || n > MAX_INT32) throw new Error("SYNC_INTERVAL_HOURS must be a positive integer");
  return n;
}

function parseByokKey(raw: string | undefined): string | null {
  if (raw === undefined || raw === "") return null;
  if (!/^[0-9a-fA-F]{64}$/.test(raw)) throw new Error("BYOK_ENCRYPTION_KEY must be exactly 64 hex characters (32 bytes)");
  return raw;
}

const TELEGRAM_VARS = ["TELEGRAM_BOT_TOKEN", "TELEGRAM_BOT_USERNAME", "TELEGRAM_WEBHOOK_SECRET"] as const;

// Error messages never include the values: they are secrets.
function parseTelegram(env: NodeJS.ProcessEnv): TelegramConfig | null {
  const set = TELEGRAM_VARS.filter((k) => env[k]);
  if (set.length === 0) return null;
  const missing = TELEGRAM_VARS.filter((k) => !env[k]);
  if (missing.length > 0) {
    throw new Error(
      `Telegram needs all of TELEGRAM_BOT_TOKEN, TELEGRAM_BOT_USERNAME and TELEGRAM_WEBHOOK_SECRET, or none; missing: ${missing.join(", ")}`,
    );
  }
  const botToken = env.TELEGRAM_BOT_TOKEN!;
  const botUsername = env.TELEGRAM_BOT_USERNAME!;
  const webhookSecret = env.TELEGRAM_WEBHOOK_SECRET!;
  if (!/^\d+:[A-Za-z0-9_-]+$/.test(botToken)) throw new Error("TELEGRAM_BOT_TOKEN is not a valid bot token");
  if (!/^[A-Za-z0-9_]{1,64}$/.test(botUsername)) throw new Error("TELEGRAM_BOT_USERNAME must be the bot username without @");
  if (!/^[A-Za-z0-9_-]{1,256}$/.test(webhookSecret)) {
    throw new Error("TELEGRAM_WEBHOOK_SECRET must be 1-256 characters of A-Z, a-z, 0-9, _ and -");
  }
  return { botToken, botUsername, webhookSecret };
}

export function loadConfig(env: NodeJS.ProcessEnv = process.env): Config {
  const missing = REQUIRED.filter((k) => !env[k]);
  if (missing.length > 0) throw new Error(`Missing required env: ${missing.join(", ")}`);
  const corsOrigin = env.CORS_ORIGIN ?? "http://localhost:5173";
  return {
    databaseUrl: env.DATABASE_URL!,
    brainUrl: env.BRAIN_URL!,
    brainToken: env.BRAIN_INTERNAL_TOKEN!,
    port: Number(env.PORT ?? 8080),
    corsOrigin,
    authBaseUrl: env.BETTER_AUTH_URL ?? corsOrigin,
    authSecret: env.BETTER_AUTH_SECRET!,
    googleClientId: env.GOOGLE_CLIENT_ID!,
    googleClientSecret: env.GOOGLE_CLIENT_SECRET!,
    dailyMessageLimit: parseDailyLimit(env.DAILY_MESSAGE_LIMIT),
    syncIntervalHours: parseSyncInterval(env.SYNC_INTERVAL_HOURS),
    byokEncryptionKey: parseByokKey(env.BYOK_ENCRYPTION_KEY),
    telegram: parseTelegram(env),
  };
}
