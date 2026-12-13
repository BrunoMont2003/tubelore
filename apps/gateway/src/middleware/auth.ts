import type { MiddlewareHandler } from "hono";

/**
 * Seam for end-user authentication. Phase 1 is single-user, so every request passes;
 * Phase 2 replaces this with JWT verification without touching the routes.
 */
export const authenticate: MiddlewareHandler = async (_c, next) => {
  await next();
};
