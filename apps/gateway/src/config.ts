export interface Config {
  databaseUrl: string;
  brainUrl: string;
  brainToken: string;
  port: number;
  corsOrigin: string;
}

export function loadConfig(env: NodeJS.ProcessEnv = process.env): Config {
  const missing = ["DATABASE_URL", "BRAIN_URL", "BRAIN_INTERNAL_TOKEN"].filter((k) => !env[k]);
  if (missing.length > 0) throw new Error(`Missing required env: ${missing.join(", ")}`);
  return {
    databaseUrl: env.DATABASE_URL!,
    brainUrl: env.BRAIN_URL!,
    brainToken: env.BRAIN_INTERNAL_TOKEN!,
    port: Number(env.PORT ?? 8080),
    corsOrigin: env.CORS_ORIGIN ?? "http://localhost:5173",
  };
}
