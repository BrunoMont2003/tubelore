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
  /** False while auto-sync is paused; "Sync now" still works. */
  sync_enabled: boolean;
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
  /** Title of the workspace source (channel) the video belongs to; null when unknown or from an older server. */
  channel?: string | null;
  /** ISO date the video was published; null when the provider did not report it. */
  published_at?: string | null;
}

/** Library filter states: `pending` covers every state before indexing finishes. */
export type VideoState = "indexed" | "pending" | "no_captions" | "failed";
/** Library filter: a state, or the videos left out of answers in this workspace. */
export type VideoFilter = VideoState | "excluded";

export interface LibraryVideo {
  id: string;
  youtube_id: string;
  title: string | null;
  published_at: string | null;
  duration_s: number | null;
  state: VideoState;
  /** Left out of answers and Deep mode in this workspace. */
  excluded: boolean;
  source_ids: string[];
  url: string;
}

export interface VideoPage {
  videos: LibraryVideo[];
  /** Videos matching every filter, for paging. */
  total: number;
  /** Per-state counts for the current source and search, ignoring the state filter. */
  counts: { all: number } & Record<VideoFilter, number>;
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
