import { describe, expect, it, vi } from "vitest";
import { inviteGuard } from "../src/auth.js";

describe("inviteGuard", () => {
  it("lets an invited email create its user, unchanged", async () => {
    const isInvited = vi.fn(async (email: string) => email === "ana@example.com");
    const user = { email: "ana@example.com", name: "Ana" };
    await expect(inviteGuard(isInvited)(user)).resolves.toEqual({ data: user });
    expect(isInvited).toHaveBeenCalledWith("ana@example.com");
  });

  it("matches the invite case-insensitively and ignores surrounding spaces", async () => {
    const isInvited = vi.fn(async (email: string) => email === "ana@example.com");
    await expect(inviteGuard(isInvited)({ email: "  Ana@Example.COM " })).resolves.toBeDefined();
    expect(isInvited).toHaveBeenCalledWith("ana@example.com");
  });

  // Returning false (not throwing) makes Better Auth's OAuth callback redirect to
  // errorCallbackURL with ?error=unable_to_create_user; a thrown APIError would surface as raw JSON.
  it("aborts the creation of an email without an invite", async () => {
    const guard = inviteGuard(async () => false);
    await expect(guard({ email: "eve@example.com" })).resolves.toBe(false);
  });

  it("rejects a user without an email", async () => {
    const isInvited = vi.fn(async () => true);
    await expect(inviteGuard(isInvited)({ email: "" })).resolves.toBe(false);
    expect(isInvited).not.toHaveBeenCalled();
  });
});
