import { describe, expect, it, vi } from "vitest";
import { inviteGuard, NOT_INVITED_MESSAGE } from "../src/auth.js";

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

  it("rejects an email without an invite", async () => {
    const guard = inviteGuard(async () => false);
    await expect(guard({ email: "eve@example.com" })).rejects.toMatchObject({
      status: "FORBIDDEN",
      body: { message: NOT_INVITED_MESSAGE },
    });
  });

  it("rejects a user without an email", async () => {
    const isInvited = vi.fn(async () => true);
    await expect(inviteGuard(isInvited)({ email: "" })).rejects.toMatchObject({ status: "FORBIDDEN" });
    expect(isInvited).not.toHaveBeenCalled();
  });
});
