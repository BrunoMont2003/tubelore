import { vi } from "vitest";
import type { BrainClient } from "../src/brain/client.js";
import { createKeyCipher } from "../src/crypto.js";
import type { WorkspaceRepository } from "../src/repository.js";
import type { ApiKeyInput, StoredApiKey, UsageRepository } from "../src/usage.js";

export const HEX_KEY = "00112233445566778899aabbccddeeff00112233445566778899aabbccddeeff";
export const NOW = new Date("2026-12-17T10:30:00.000Z");
export const DAY = "2026-12-17";

/** Management methods of WorkspaceRepository for tests that never reach them: everything is "not found". */
export const noManagement: Pick<
  WorkspaceRepository,
  "renameWorkspace" | "deleteWorkspace" | "setSourceSync" | "syncSourceNow" | "moveSource" | "retryVideo" | "setVideoExcluded"
> = {
  renameWorkspace: async () => null,
  deleteWorkspace: async () => false,
  setSourceSync: async () => null,
  syncSourceNow: async () => null,
  moveSource: async () => ({ status: "source_not_found" }),
  retryVideo: async () => "not_found",
  setVideoExcluded: async () => false,
};

export interface FakeUsage extends UsageRepository {
  counts: Map<string, number>;
  limits: Map<string, number>;
  keys: Map<string, StoredApiKey>;
}

/** In-memory UsageRepository mirroring the SQL semantics: count only while below the limit. */
export function fakeUsage(): FakeUsage {
  const counts = new Map<string, number>();
  const limits = new Map<string, number>();
  const keys = new Map<string, StoredApiKey>();
  const id = (user: string, day: string) => `${user}|${day}`;
  const fake: FakeUsage = {
    counts,
    limits,
    keys,
    consumeMessage: vi.fn(async (user, day, defaultLimit, cost = 1) => {
      const limit = limits.get(user) ?? defaultLimit;
      const used = counts.get(id(user, day)) ?? 0;
      if (used + cost > limit) return { allowed: false, used, limit };
      counts.set(id(user, day), used + cost);
      return { allowed: true, used: used + cost, limit };
    }),
    usage: vi.fn(async (user, day, defaultLimit) => ({
      used: counts.get(id(user, day)) ?? 0,
      limit: limits.get(user) ?? defaultLimit,
    })),
    getApiKey: vi.fn(async (user) => keys.get(user) ?? null),
    saveApiKey: vi.fn(async (user: string, key: ApiKeyInput) => {
      const stored = { ...key, updated_at: "2026-12-17T10:30:00.000Z" };
      keys.set(user, stored);
      return stored;
    }),
    deleteApiKey: vi.fn(async (user) => void keys.delete(user)),
  };
  return fake;
}

/** Quota/BYOK deps for createApp; spread first so a test can override any of them. */
export function quotaDeps(over: { dailyLimit?: number; cipher?: ReturnType<typeof createKeyCipher> | null } = {}) {
  return {
    usage: fakeUsage(),
    dailyLimit: over.dailyLimit ?? 20,
    cipher: over.cipher === undefined ? createKeyCipher(HEX_KEY) : over.cipher,
    now: () => NOW,
  };
}

export function okCheckKey() {
  return vi.fn<BrainClient["checkKey"]>(async () => ({ ok: true }));
}
