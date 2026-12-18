import postgres from "postgres";

export interface QuotaStatus {
  used: number;
  limit: number;
}

export interface ApiKeyInput {
  provider: string;
  model: string;
  encrypted_key: string;
  key_hint: string;
}

export interface StoredApiKey extends ApiKeyInput {
  updated_at: string;
}

/** Daily question counters and per-user own keys. Every method is scoped to one user id. */
export interface UsageRepository {
  /** Counts `cost` questions (default 1) for `day` (UTC, YYYY-MM-DD) only while `messages + cost <= limit`, atomically. */
  consumeMessage(userId: string, day: string, defaultLimit: number, cost?: number): Promise<QuotaStatus & { allowed: boolean }>;
  usage(userId: string, day: string, defaultLimit: number): Promise<QuotaStatus>;
  getApiKey(userId: string): Promise<StoredApiKey | null>;
  saveApiKey(userId: string, key: ApiKeyInput): Promise<StoredApiKey>;
  /** No-op when the user has no key. */
  deleteApiKey(userId: string): Promise<void>;
}

interface KeyRow {
  provider: string;
  model: string;
  encrypted_key: string;
  key_hint: string;
  updated_at: Date;
}

const toStored = (row: KeyRow): StoredApiKey => ({
  provider: row.provider,
  model: row.model,
  encrypted_key: row.encrypted_key,
  key_hint: row.key_hint,
  updated_at: row.updated_at.toISOString(),
});

export function createPgUsageRepository(databaseUrl: string): UsageRepository & { close(): Promise<void> } {
  const sql = postgres(databaseUrl, { max: 5 });

  const status = async (userId: string, day: string, defaultLimit: number): Promise<QuotaStatus> => {
    const [row] = await sql<QuotaStatus[]>`
      select coalesce((select messages from daily_usage where user_id = ${userId} and day = ${day}), 0)::int as used,
             coalesce((select daily_messages from user_limits where user_id = ${userId}), ${defaultLimit})::int as "limit"`;
    return row!;
  };

  return {
    async consumeMessage(userId, day, defaultLimit, cost = 1) {
      // One statement: the conflict branch re-checks the limit under the row lock, so concurrent calls cannot overshoot.
      const rows = await sql<{ used: number; limit: number }[]>`
        with lim as (select coalesce((select daily_messages from user_limits where user_id = ${userId}), ${defaultLimit}) as v)
        insert into daily_usage as d (user_id, day, messages)
        select ${userId}, ${day}::date, ${cost}::int from lim where lim.v >= ${cost}::int
        on conflict (user_id, day) do update set messages = d.messages + ${cost}::int
          where d.messages + ${cost}::int <= (select v from lim)
        returning d.messages as used, (select v from lim) as "limit"`;
      if (rows[0]) return { allowed: true, used: rows[0].used, limit: rows[0].limit };
      return { allowed: false, ...(await status(userId, day, defaultLimit)) };
    },
    usage: (userId, day, defaultLimit) => status(userId, day, defaultLimit),
    async getApiKey(userId) {
      const [row] = await sql<KeyRow[]>`
        select provider, model, encrypted_key, key_hint, updated_at from api_keys where user_id = ${userId}`;
      return row ? toStored(row) : null;
    },
    async saveApiKey(userId, key) {
      const [row] = await sql<KeyRow[]>`
        insert into api_keys (user_id, provider, model, encrypted_key, key_hint)
        values (${userId}, ${key.provider}, ${key.model}, ${key.encrypted_key}, ${key.key_hint})
        on conflict (user_id) do update set provider = excluded.provider, model = excluded.model,
          encrypted_key = excluded.encrypted_key, key_hint = excluded.key_hint, updated_at = now()
        returning provider, model, encrypted_key, key_hint, updated_at`;
      return toStored(row!);
    },
    async deleteApiKey(userId) {
      await sql`delete from api_keys where user_id = ${userId}`;
    },
    close: () => sql.end(),
  };
}
