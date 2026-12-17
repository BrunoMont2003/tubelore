import { createMiddleware } from "hono/factory";
import type { AuthGateway, AuthUser } from "../auth.js";

export type AuthEnv = { Variables: { user: AuthUser } };

/** Rejects requests without a session; downstream handlers read the user from `c.var.user`. */
export function authenticate(auth: AuthGateway) {
  return createMiddleware<AuthEnv>(async (c, next) => {
    const user = await auth.getUser(c.req.raw.headers);
    if (!user) return c.json({ error: "unauthorized", message: "Sign in required" }, 401);
    c.set("user", user);
    await next();
  });
}
