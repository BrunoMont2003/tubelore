export interface User {
  id: string;
  email: string;
  name: string;
}

export interface Workspace {
  id: string;
  name: string;
  videos_indexed: number;
}

export interface SourceProgress {
  id: string;
  kind: string;
  youtube_ref: string;
  title: string | null;
  last_synced_at: string | null;
  videos_total: number;
  videos_indexed: number;
  videos_pending: number;
  videos_failed: number;
  videos_no_captions: number;
  /** Videos left out because the owner reached the video limit. */
  skipped_videos: number;
  /** Pending videos paused until next month by the transcript budget. */
  videos_waiting_budget: number;
  /** Next scheduled check; null for video sources, when sync is off, or before the first sync. */
  next_sync_at: string | null;
}

export interface ApiKeyInfo {
  provider: string;
  model: string;
  key_hint: string;
}

export interface Usage {
  day: string;
  used: number;
  limit: number;
  resets_at: string;
  byok: ApiKeyInfo | null;
  /** Daily questions one Deep answer uses. */
  deep_cost: number;
}

export interface SavedApiKey extends ApiKeyInfo {
  updated_at: string;
}

export interface ProviderModels {
  id: string;
  label: string;
  models: string[];
  default: string;
}

export interface Citation {
  n: number;
  video_youtube_id: string;
  title: string;
  quote: string;
  start_s: number;
  url: string;
}

export interface AnswerStep {
  tool: string;
  input: string;
}

export type AnswerEvent =
  | ({ type: "step" } & AnswerStep)
  | { type: "token"; text: string }
  | { type: "citation"; citation: Citation }
  | { type: "notice"; code: string; message: string }
  | { type: "done"; dropped_citations: number; retrieved: number }
  | { type: "error"; message: string };

export type AnswerStatus = "streaming" | "done" | "error";

export type ChatTurn =
  | { role: "user"; content: string }
  | { role: "assistant"; content: string; citations: Citation[]; status: AnswerStatus; error?: string; steps: AnswerStep[]; notice?: string };

export type TelegramStatus =
  | { bot_username: string; linked: false }
  | {
      bot_username: string;
      linked: true;
      username: string | null;
      linked_at: string;
      workspace: { id: string; name: string } | null;
    };

export interface TelegramLink {
  url: string;
  expires_at: string;
}
