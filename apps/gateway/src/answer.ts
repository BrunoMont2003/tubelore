import type { AnswerEvent, ChatMessage } from "./adapters/types.js";
import { BrainUnavailableError, type BrainClient, type BrainRequest } from "./brain/client.js";
import type { KeyCipher } from "./crypto.js";
import type { WorkspaceRepository } from "./repository.js";
import type { UsageRepository } from "./usage.js";

export type AnswerFailure =
  | { status: 404; body: { error: "workspace_not_found"; message: string } }
  | { status: 429; body: { error: "quota_exceeded"; message: string; limit: number; used: number; resets_at: string } }
  | { status: 500; body: { error: "key_unreadable"; message: string } }
  | { status: 502; body: { error: "brain_unavailable"; message: string } };

export type AnswerResult = { ok: true; events: AsyncIterable<AnswerEvent> } | ({ ok: false } & AnswerFailure);

export interface AnswerOptions {
  /** Multi-step answer: costs `DEEP_COST` daily questions unless the user has an own key. */
  deep?: boolean;
}

export interface AnswerService {
  /** Ownership, then own key or daily quota, then the brain stream. Channel-agnostic: callers deliver the events. */
  answer(userId: string, workspaceId: string, messages: ChatMessage[], signal?: AbortSignal, options?: AnswerOptions): Promise<AnswerResult>;
}

export interface AnswerServiceDeps {
  repo: Pick<WorkspaceRepository, "workspaceExists">;
  brain: Pick<BrainClient, "answer">;
  usage: Pick<UsageRepository, "getApiKey" | "consumeMessage">;
  /** Free questions per user and UTC day, unless `user_limits` overrides it. */
  dailyLimit: number;
  /** Null when BYOK is disabled: stored keys are ignored. */
  cipher: KeyCipher | null;
  now?: () => Date;
}

/** Daily questions one deep answer uses. */
export const DEEP_COST = 3;

export const utcDay = (now: Date) => now.toISOString().slice(0, 10);
export const nextUtcMidnight = (now: Date) =>
  new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate() + 1)).toISOString();

export function createAnswerService({ repo, brain, usage, dailyLimit, cipher, now = () => new Date() }: AnswerServiceDeps): AnswerService {
  return {
    async answer(userId, workspaceId, messages, signal, { deep = false } = {}) {
      if (!(await repo.workspaceExists(userId, workspaceId))) {
        return { ok: false, status: 404, body: { error: "workspace_not_found", message: "Workspace not found" } };
      }

      // Own key: forwarded to the brain and never counted. Otherwise count against today's free questions
      // (a brain failure below does not refund).
      const request: BrainRequest = { workspace_id: workspaceId, messages, ...(deep ? { mode: "deep" as const } : {}) };
      const own = cipher ? await usage.getApiKey(userId) : null;
      if (own && cipher) {
        try {
          request.model = own.model;
          request.api_key = cipher.decrypt(own.encrypted_key);
        } catch {
          return {
            ok: false,
            status: 500,
            body: { error: "key_unreadable", message: "Your stored API key could not be read. Remove it and add it again." },
          };
        }
      } else {
        const at = now();
        const taken = await usage.consumeMessage(userId, utcDay(at), dailyLimit, deep ? DEEP_COST : 1);
        if (!taken.allowed) {
          return {
            ok: false,
            status: 429,
            body: {
              error: "quota_exceeded",
              message: deep
                ? `A deep question uses ${DEEP_COST} of your daily questions and you have ${Math.max(taken.limit - taken.used, 0)} left. Ask a normal question or add your own key in Settings.`
                : `You have used your ${taken.limit} free questions for today. Add your own API key to keep asking.`,
              limit: taken.limit,
              used: taken.used,
              resets_at: nextUtcMidnight(at),
            },
          };
        }
      }

      try {
        return { ok: true, events: await brain.answer(request, signal) };
      } catch (err) {
        if (err instanceof BrainUnavailableError) {
          return { ok: false, status: 502, body: { error: "brain_unavailable", message: "Brain service unavailable" } };
        }
        throw err;
      }
    },
  };
}
