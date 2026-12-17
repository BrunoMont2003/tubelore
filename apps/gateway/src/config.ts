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
  /** 64 hex chars (32 bytes); null disables bring-your-own-key. */
  byokEncryptionKey: string | null;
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

function parseByokKey(raw: string | undefined): string | null {
  if (raw === undefined || raw === "") return null;
  if (!/^[0-9a-fA-F]{64}$/.test(raw)) throw new Error("BYOK_ENCRYPTION_KEY must be exactly 64 hex characters (32 bytes)");
  return raw;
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
    byokEncryptionKey: parseByokKey(env.BYOK_ENCRYPTION_KEY),
  };
}
