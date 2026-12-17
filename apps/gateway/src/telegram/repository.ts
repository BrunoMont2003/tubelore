import postgres from "postgres";
import type { ChatMessage } from "../adapters/types.js";

export interface LinkedAccount {
  userId: string;
  email: string;
  username: string | null;
  /** The workspace the bot answers from; null when none was chosen or it was deleted. */
  workspaceId: string | null;
}

export interface TelegramStatus {
  username: string | null;
  linked_at: string;
  workspace: { id: string; name: string } | null;
}

/** Telegram links, deep-link tokens and server-side conversation history. */
export interface TelegramRepository {
  findLink(telegramUserId: number): Promise<LinkedAccount | null>;
  /** Single use: deletes the token and returns its user; null when unknown or expired. */
  consumeLinkToken(tokenHash: string, now: Date): Promise<{ userId: string; email: string } | null>;
  /** One link per user (upsert); "taken" when the Telegram account belongs to another user. */
  linkAccount(input: {
    userId: string;
    telegramUserId: number;
    username: string | null;
    workspaceId: string | null;
  }): Promise<"linked" | "taken">;
  setActiveWorkspace(userId: string, workspaceId: string): Promise<void>;
  getStatus(userId: string): Promise<TelegramStatus | null>;
  /** Stores the token hash and deletes the user's earlier tokens. */
  createLinkToken(userId: string, tokenHash: string, expiresAt: Date): Promise<void>;
  /** No-op when not linked. */
  unlink(userId: string): Promise<void>;
  /** The latest conversation of user + workspace + chat, created when there is none. */
  currentConversation(userId: string, workspaceId: string, chatRef: string): Promise<string>;
  startConversation(userId: string, workspaceId: string, chatRef: string): Promise<string>;
  /** The last `limit` messages, oldest first. */
  recentMessages(conversationId: string, limit: number): Promise<ChatMessage[]>;
  addMessages(conversationId: string, messages: ChatMessage[]): Promise<void>;
}

const UNIQUE_VIOLATION = "23505";
const CHANNEL = "telegram";

export function createPgTelegramRepository(databaseUrl: string): TelegramRepository & { close(): Promise<void> } {
  const sql = postgres(databaseUrl, { max: 5 });

  const start = async (userId: string, workspaceId: string, chatRef: string) => {
    const [row] = await sql<{ id: string }[]>`
      insert into conversations (user_id, workspace_id, channel, external_ref)
      values (${userId}, ${workspaceId}, ${CHANNEL}, ${chatRef}) returning id`;
    return row!.id;
  };

  return {
    async findLink(telegramUserId) {
      const [row] = await sql<{ user_id: string; email: string; username: string | null; workspace_id: string | null }[]>`
        select l.user_id, u.email, l.username, l.workspace_id
        from telegram_links l join users u on u.id = l.user_id
        where l.telegram_user_id = ${telegramUserId}`;
      return row ? { userId: row.user_id, email: row.email, username: row.username, workspaceId: row.workspace_id } : null;
    },
    async consumeLinkToken(tokenHash, now) {
      const [row] = await sql<{ user_id: string; email: string; expires_at: Date }[]>`
        with gone as (delete from link_tokens where token_hash = ${tokenHash} returning user_id, expires_at)
        select g.user_id, u.email, g.expires_at from gone g join users u on u.id = g.user_id`;
      return row && row.expires_at > now ? { userId: row.user_id, email: row.email } : null;
    },
    async linkAccount({ userId, telegramUserId, username, workspaceId }) {
      try {
        await sql`
          insert into telegram_links (user_id, telegram_user_id, username, workspace_id)
          values (${userId}, ${telegramUserId}, ${username}, ${workspaceId})
          on conflict (user_id) do update set telegram_user_id = excluded.telegram_user_id,
            username = excluded.username, workspace_id = excluded.workspace_id, linked_at = now()`;
        return "linked";
      } catch (err) {
        if ((err as { code?: string }).code === UNIQUE_VIOLATION) return "taken";
        throw err;
      }
    },
    async setActiveWorkspace(userId, workspaceId) {
      await sql`update telegram_links set workspace_id = ${workspaceId} where user_id = ${userId}`;
    },
    async getStatus(userId) {
      const [row] = await sql<{ username: string | null; linked_at: Date; ws_id: string | null; ws_name: string | null }[]>`
        select l.username, l.linked_at, w.id as ws_id, w.name as ws_name
        from telegram_links l left join workspaces w on w.id = l.workspace_id
        where l.user_id = ${userId}`;
      if (!row) return null;
      return {
        username: row.username,
        linked_at: row.linked_at.toISOString(),
        workspace: row.ws_id && row.ws_name !== null ? { id: row.ws_id, name: row.ws_name } : null,
      };
    },
    async createLinkToken(userId, tokenHash, expiresAt) {
      await sql.begin(async (tx) => {
        await tx`delete from link_tokens where user_id = ${userId}`;
        await tx`
          insert into link_tokens (token_hash, user_id, provider, expires_at)
          values (${tokenHash}, ${userId}, ${CHANNEL}, ${expiresAt})`;
      });
    },
    async unlink(userId) {
      await sql`delete from telegram_links where user_id = ${userId}`;
    },
    async currentConversation(userId, workspaceId, chatRef) {
      const [row] = await sql<{ id: string }[]>`
        select id from conversations
        where user_id = ${userId} and channel = ${CHANNEL} and external_ref = ${chatRef} and workspace_id = ${workspaceId}
        order by started_at desc limit 1`;
      return row ? row.id : start(userId, workspaceId, chatRef);
    },
    startConversation: start,
    async recentMessages(conversationId, limit) {
      const rows = await sql<{ role: "user" | "assistant"; content: string }[]>`
        select role, content from (
          select id, role, content from messages where conversation_id = ${conversationId} order by id desc limit ${limit}
        ) recent order by id`;
      return rows.map((r) => ({ role: r.role, content: r.content }));
    },
    async addMessages(conversationId, messages) {
      if (messages.length === 0) return;
      // Sequential inserts in one transaction, so ids follow array order.
      await sql.begin(async (tx) => {
        for (const m of messages) {
          await tx`insert into messages (conversation_id, role, content) values (${conversationId}, ${m.role}, ${m.content})`;
        }
      });
    },
    close: () => sql.end(),
  };
}
