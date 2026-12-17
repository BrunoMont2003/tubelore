import { Hono } from "hono";
import { cors } from "hono/cors";
import { streamSSE } from "hono/streaming";
import { webAdapter } from "./adapters/web.js";
import { BrainUnavailableError, type BrainClient } from "./brain/client.js";
import { authenticate } from "./middleware/auth.js";
import { parseMessagesBody } from "./messages.js";
import type { WorkspaceRepository } from "./repository.js";

export interface AppDeps {
  repo: WorkspaceRepository;
  brain: Pick<BrainClient, "answer">;
  corsOrigin: string;
}

export function createApp({ repo, brain, corsOrigin }: AppDeps): Hono {
  const app = new Hono();

  app.use("*", cors({ origin: corsOrigin }));
  app.get("/healthz", (c) => c.json({ status: "ok" }));

  const v1 = new Hono();
  v1.use("*", authenticate);

  v1.get("/workspaces", async (c) => c.json(await repo.listWorkspaces()));

  v1.get("/workspaces/:id/sources", async (c) => {
    const workspaceId = c.req.param("id");
    if (!(await repo.workspaceExists(workspaceId))) {
      return c.json({ error: "workspace_not_found", message: "Workspace not found" }, 404);
    }
    return c.json(await repo.listSources(workspaceId));
  });

  v1.post("/workspaces/:id/messages", async (c) => {
    let raw: unknown;
    try {
      raw = await c.req.json();
    } catch {
      return c.json({ error: "invalid_request", message: "body must be valid JSON" }, 400);
    }
    const parsed = parseMessagesBody(raw);
    if (!parsed.ok) return c.json({ error: "invalid_request", message: parsed.message }, 400);

    const workspaceId = c.req.param("id");
    if (!(await repo.workspaceExists(workspaceId))) {
      return c.json({ error: "workspace_not_found", message: "Workspace not found" }, 404);
    }

    const upstream = new AbortController();
    let answer;
    try {
      answer = await brain.answer({ workspace_id: workspaceId, messages: parsed.messages }, upstream.signal);
    } catch (err) {
      if (err instanceof BrainUnavailableError) {
        return c.json({ error: "brain_unavailable", message: "Brain service unavailable" }, 502);
      }
      throw err;
    }

    return streamSSE(c, async (stream) => {
      stream.onAbort(() => upstream.abort());
      try {
        await webAdapter.deliver(stream, answer);
      } catch {
        if (!upstream.signal.aborted) {
          await stream.write('event: error\ndata: {"message":"Brain stream interrupted"}\n\n');
        }
      } finally {
        upstream.abort();
      }
    });
  });

  app.route("/v1", v1);
  return app;
}
