import { serve } from "@hono/node-server";
import { createApp } from "./app.js";
import { createBrainClient } from "./brain/client.js";
import { loadConfig } from "./config.js";
import { createPgRepository } from "./repository.js";

const config = loadConfig();
const repo = createPgRepository(config.databaseUrl);
const brain = createBrainClient({ baseUrl: config.brainUrl, token: config.brainToken });
const app = createApp({ repo, brain, corsOrigin: config.corsOrigin });

const server = serve({ fetch: app.fetch, port: config.port }, (info) => {
  console.log(`gateway listening on :${info.port}`);
});

for (const sig of ["SIGINT", "SIGTERM"] as const) {
  process.on(sig, () => {
    server.close();
    void repo.close().finally(() => process.exit(0));
  });
}
