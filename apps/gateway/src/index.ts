import { serve } from "@hono/node-server";
import pg from "pg";
import { createApp } from "./app.js";
import { betterAuthGateway, createBetterAuth } from "./auth.js";
import { createBrainClient } from "./brain/client.js";
import { loadConfig } from "./config.js";
import { createKeyCipher } from "./crypto.js";
import { createPgRepository } from "./repository.js";
import { createPgUsageRepository } from "./usage.js";

const config = loadConfig();
const repo = createPgRepository(config.databaseUrl);
const usage = createPgUsageRepository(config.databaseUrl);
const authPool = new pg.Pool({ connectionString: config.databaseUrl, max: 5 });
const auth = betterAuthGateway(
  createBetterAuth({
    pool: authPool,
    baseUrl: config.authBaseUrl,
    secret: config.authSecret,
    googleClientId: config.googleClientId,
    googleClientSecret: config.googleClientSecret,
  }),
);
const brain = createBrainClient({ baseUrl: config.brainUrl, token: config.brainToken });
const app = createApp({
  auth,
  repo,
  brain,
  usage,
  dailyLimit: config.dailyMessageLimit,
  cipher: config.byokEncryptionKey ? createKeyCipher(config.byokEncryptionKey) : null,
  corsOrigin: config.corsOrigin,
  trustedOrigin: config.authBaseUrl,
});

const server = serve({ fetch: app.fetch, port: config.port }, (info) => {
  console.log(`gateway listening on :${info.port}`);
});

for (const sig of ["SIGINT", "SIGTERM"] as const) {
  process.on(sig, () => {
    server.close();
    void Promise.all([repo.close(), usage.close(), authPool.end()]).finally(() => process.exit(0));
  });
}
