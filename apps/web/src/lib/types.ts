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
}

export interface Citation {
  n: number;
  video_youtube_id: string;
  title: string;
  quote: string;
  start_s: number;
  url: string;
}

export type AnswerEvent =
  | { type: "token"; text: string }
  | { type: "citation"; citation: Citation }
  | { type: "done"; dropped_citations: number; retrieved: number }
  | { type: "error"; message: string };

export type AnswerStatus = "streaming" | "done" | "error";

export type ChatTurn =
  | { role: "user"; content: string }
  | { role: "assistant"; content: string; citations: Citation[]; status: AnswerStatus; error?: string };
