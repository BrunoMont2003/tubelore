import { betterAuth } from "better-auth";
import { APIError } from "better-auth/api";
import type { Pool } from "pg";

export interface AuthUser {
  id: string;
  email: string;
  name: string;
}

/**
 * What the routes need from authentication: the auth endpoints themselves (mounted at
 * /v1/auth/*) and the user behind a request. Tests inject a fake; production uses Better Auth.
 */
export interface AuthGateway {
  handler(req: Request): Promise<Response>;
  getUser(headers: Headers): Promise<AuthUser | null>;
}

export const NOT_INVITED_MESSAGE = "This email has no invite. Ask the owner for one.";

export function normalizeEmail(email: string): string {
  return email.trim().toLowerCase();
}

/**
 * Better Auth `user.create.before` hook: sign-up is invite-only, so a user row is created
 * only for an email present in `invites`. Existing users sign in without this check.
 */
export function inviteGuard(isInvited: (email: string) => Promise<boolean>) {
  return async <U extends { email: string }>(user: U): Promise<{ data: U }> => {
    const email = normalizeEmail(user.email ?? "");
    if (!email || !(await isInvited(email))) {
      throw new APIError("FORBIDDEN", { message: NOT_INVITED_MESSAGE });
    }
    return { data: user };
  };
}

export interface BetterAuthOptions {
  pool: Pool;
  baseUrl: string;
  secret: string;
  googleClientId: string;
  googleClientSecret: string;
}

const timestamps = { createdAt: "created_at", updatedAt: "updated_at" } as const;

export function createBetterAuth({ pool, baseUrl, secret, googleClientId, googleClientSecret }: BetterAuthOptions) {
  const isInvited = async (email: string) =>
    (await pool.query("select 1 from invites where email = $1", [email])).rowCount === 1;

  return betterAuth({
    appName: "TubeLore",
    baseURL: baseUrl,
    basePath: "/v1/auth",
    secret,
    trustedOrigins: [baseUrl],
    database: pool,
    user: { modelName: "users", fields: { emailVerified: "email_verified", ...timestamps } },
    session: {
      modelName: "sessions",
      fields: { userId: "user_id", expiresAt: "expires_at", ipAddress: "ip_address", userAgent: "user_agent", ...timestamps },
    },
    account: {
      modelName: "accounts",
      encryptOAuthTokens: true,
      fields: {
        userId: "user_id",
        accountId: "account_id",
        providerId: "provider_id",
        accessToken: "access_token",
        refreshToken: "refresh_token",
        idToken: "id_token",
        accessTokenExpiresAt: "access_token_expires_at",
        refreshTokenExpiresAt: "refresh_token_expires_at",
        ...timestamps,
      },
    },
    verification: { modelName: "verifications", fields: { expiresAt: "expires_at", ...timestamps } },
    socialProviders: { google: { clientId: googleClientId, clientSecret: googleClientSecret } },
    databaseHooks: { user: { create: { before: inviteGuard(isInvited) } } },
    advanced: {
      // Explicit so the checks also run under NODE_ENV=test, where Better Auth skips them by default.
      disableOriginCheck: false,
      cookiePrefix: "tubelore",
      database: { generateId: "uuid" },
      // Prod sits behind a Cloudflare tunnel and Caddy; the client IP arrives in this header.
      ipAddress: { ipAddressHeaders: ["cf-connecting-ip", "x-forwarded-for"] },
    },
  });
}

export function betterAuthGateway(auth: ReturnType<typeof createBetterAuth>): AuthGateway {
  return {
    handler: (req) => auth.handler(req),
    async getUser(headers) {
      const session = await auth.api.getSession({ headers });
      if (!session) return null;
      const { id, email, name } = session.user;
      return { id, email, name };
    },
  };
}
