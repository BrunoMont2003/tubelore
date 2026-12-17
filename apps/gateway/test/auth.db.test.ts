import { makeSignature } from "better-auth/crypto";
import pg from "pg";
import { afterAll, beforeEach, describe, expect, it } from "vitest";
import { betterAuthGateway, createBetterAuth } from "../src/auth.js";

// Runs against a migrated Postgres (CI node job, or `make migrate` locally); skipped otherwise.
const url = process.env.DATABASE_URL_TEST;
const SECRET = "test-secret-with-enough-entropy-0123456789";
const DOMAIN = "@auth-db-test.example.com";
const GOOGLE = { method: "oauth", oauth: { providerId: "google" } } as const;

describe.skipIf(!url)("Better Auth on the real schema", () => {
  const pool = new pg.Pool({ connectionString: url, max: 2 });
  const auth = createBetterAuth({
    pool,
    baseUrl: "http://localhost:5173",
    secret: SECRET,
    googleClientId: "test-client",
    googleClientSecret: "test-secret",
  });

  const userCount = async () =>
    Number((await pool.query("select count(*) from users where email like $1", [`%${DOMAIN}`])).rows[0].count);

  beforeEach(async () => {
    await pool.query("delete from users where email like $1", [`%${DOMAIN}`]);
    await pool.query("delete from invites where email like $1", [`%${DOMAIN}`]);
  });
  afterAll(async () => {
    await pool.query("delete from users where email like $1", [`%${DOMAIN}`]);
    await pool.query("delete from invites where email like $1", [`%${DOMAIN}`]);
    await pool.end();
  });

  it("refuses to create a user without an invite and writes nothing", async () => {
    const ctx = await auth.$context;
    const created = await ctx.internalAdapter.createUser({ email: `eve${DOMAIN}`, name: "Eve", emailVerified: true }, GOOGLE);
    expect(created).toBeNull();
    expect(await userCount()).toBe(0);
  });

  it("refuses an invited user whose email is not verified and writes nothing", async () => {
    await pool.query("insert into invites (email) values ($1)", [`ana${DOMAIN}`]);
    const ctx = await auth.$context;
    const created = await ctx.internalAdapter.createUser({ email: `ana${DOMAIN}`, name: "Ana", emailVerified: false }, GOOGLE);
    expect(created).toBeNull();
    expect(await userCount()).toBe(0);
  });

  it("creates an invited user with a uuid id, and resolves it from a signed session cookie", async () => {
    await pool.query("insert into invites (email) values ($1)", [`ana${DOMAIN}`]);
    const ctx = await auth.$context;
    const user = await ctx.internalAdapter.createUser({ email: `Ana${DOMAIN}`, name: "Ana", emailVerified: true }, GOOGLE);
    expect(user.id).toMatch(/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/);
    const row = (await pool.query("select email, email_verified from users where id = $1", [user.id])).rows[0];
    expect(row).toEqual({ email: `ana${DOMAIN}`, email_verified: true });

    const session = await ctx.internalAdapter.createSession(user.id);
    const signed = `${session.token}.${await makeSignature(session.token, SECRET)}`;
    const gateway = betterAuthGateway(auth);
    const headers = new Headers({ cookie: `tubelore.session_token=${encodeURIComponent(signed)}` });
    expect(await gateway.getUser(headers)).toEqual({ id: user.id, email: `ana${DOMAIN}`, name: "Ana" });

    expect(await gateway.getUser(new Headers())).toBeNull();
    const forged = new Headers({ cookie: `tubelore.session_token=${encodeURIComponent(`${session.token}.bad`)}` });
    expect(await gateway.getUser(forged)).toBeNull();
  });

  it("starts Google sign-in under /v1/auth and rejects untrusted origins and callbacks", async () => {
    const gateway = betterAuthGateway(auth);
    const start = (opts: { origin?: string; cookie?: string; callbackURL?: string } = {}) =>
      gateway.handler(
        new Request("http://localhost:5173/v1/auth/sign-in/social", {
          method: "POST",
          headers: {
            "content-type": "application/json",
            origin: opts.origin ?? "http://localhost:5173",
            ...(opts.cookie ? { cookie: opts.cookie } : {}),
          },
          body: JSON.stringify({ provider: "google", callbackURL: opts.callbackURL ?? "/" }),
        }),
      );

    const res = await start();
    expect(res.status).toBe(200);
    const { url: redirect } = (await res.json()) as { url: string };
    const google = new URL(redirect);
    expect(google.origin).toBe("https://accounts.google.com");
    expect(google.searchParams.get("redirect_uri")).toBe("http://localhost:5173/v1/auth/callback/google");

    expect((await start({ callbackURL: "https://evil.example.com/" })).status).toBe(403);
    expect((await start({ origin: "https://evil.example.com", cookie: "tubelore.session_token=x" })).status).toBe(403);
  });

  it("sets a Secure, SameSite=Lax state cookie behind a TLS-terminating proxy", async () => {
    const secure = createBetterAuth({
      pool,
      baseUrl: "https://tubelore.example.com",
      secret: SECRET,
      googleClientId: "test-client",
      googleClientSecret: "test-secret",
    });
    const res = await betterAuthGateway(secure).handler(
      new Request("http://gateway:8080/v1/auth/sign-in/social", {
        method: "POST",
        headers: { "content-type": "application/json", origin: "https://tubelore.example.com" },
        body: JSON.stringify({ provider: "google", callbackURL: "/" }),
      }),
    );
    expect(res.status).toBe(200);
    const cookies = res.headers.getSetCookie();
    expect(cookies.some((c) => /^__Secure-tubelore\.state=.*Secure.*SameSite=Lax/i.test(c))).toBe(true);
  });
});
