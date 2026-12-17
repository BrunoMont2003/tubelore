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
}

const REQUIRED = [
  "DATABASE_URL",
  "BRAIN_URL",
  "BRAIN_INTERNAL_TOKEN",
  "BETTER_AUTH_SECRET",
  "GOOGLE_CLIENT_ID",
  "GOOGLE_CLIENT_SECRET",
] as const;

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
  };
}
