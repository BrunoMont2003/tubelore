import { serve } from "@hono/node-server";
import pg from "pg";
import { createApp } from "./app.js";
import { betterAuthGateway, createBetterAuth } from "./auth.js";
import { createBrainClient } from "./brain/client.js";
import { loadConfig } from "./config.js";
import { createAnswerService } from "./answer.js";
import { createKeyCipher } from "./crypto.js";
import { createPgRepository } from "./repository.js";
import { Bot } from "grammy";
import { grammyApi } from "./telegram/api.js";
import { createPgTelegramRepository } from "./telegram/repository.js";
import { createTelegramService } from "./telegram/service.js";
import { createPgUsageRepository } from "./usage.js";

const config = loadConfig();
const repo = createPgRepository(config.databaseUrl, { syncIntervalHours: config.syncIntervalHours });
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
const cipher = config.byokEncryptionKey ? createKeyCipher(config.byokEncryptionKey) : null;

const tg = config.telegram;
const telegramRepo = tg ? createPgTelegramRepository(config.databaseUrl) : null;
const telegram =
  tg && telegramRepo
    ? {
        botUsername: tg.botUsername,
        webhookSecret: tg.webhookSecret,
        repo: telegramRepo,
        service: createTelegramService({
          token: tg.botToken,
          botUsername: tg.botUsername,
          api: grammyApi(new Bot(tg.botToken)),
          repo: telegramRepo,
          workspaces: repo,
          answers: createAnswerService({ repo, brain, usage, dailyLimit: config.dailyMessageLimit, cipher }),
          appUrl: config.authBaseUrl,
          secrets: [tg.webhookSecret],
        }),
      }
    : undefined;

const app = createApp({
  auth,
  repo,
  brain,
  usage,
  dailyLimit: config.dailyMessageLimit,
  cipher,
  corsOrigin: config.corsOrigin,
  trustedOrigin: config.authBaseUrl,
  telegram,
});

const server = serve({ fetch: app.fetch, port: config.port }, (info) => {
  console.log(`gateway listening on :${info.port}`);
});

if (tg && telegram) {
  // A failed registration must not stop the gateway (web keeps working); the error text is scrubbed of the token.
  telegram.service
    .registerWebhook(`${config.authBaseUrl.replace(/\/+$/, "")}/v1/telegram/webhook`, tg.webhookSecret)
    .then(() => console.log("telegram webhook registered"))
    .catch((err: unknown) => {
      const detail = err instanceof Error ? `${err.name}: ${err.message}` : String(err);
      console.error(`telegram setWebhook failed: ${detail.split(tg.botToken).join("***").split(tg.webhookSecret).join("***")}`);
    });
}

for (const sig of ["SIGINT", "SIGTERM"] as const) {
  process.on(sig, () => {
    server.close();
    void Promise.all([repo.close(), usage.close(), authPool.end(), telegramRepo?.close()]).finally(() => process.exit(0));
  });
}
