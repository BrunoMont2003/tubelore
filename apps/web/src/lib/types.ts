export interface Workspace {
  id: string;
  name: string;
  videos_indexed: number;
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
