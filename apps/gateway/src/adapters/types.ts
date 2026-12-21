export interface Citation {
  n: number;
  video_youtube_id: string;
  title: string;
  quote: string;
  start_s: number;
  url: string;
  /** Title of the workspace source the video belongs to; added by the brain, passed through unchanged. */
  channel?: string | null;
  /** ISO 8601 publication date of the video. */
  published_at?: string | null;
}

export type Usage = Record<string, unknown>;

export type AnswerEvent =
  | { type: "token"; text: string }
  | { type: "step"; tool: string; input: string }
  | { type: "citation"; citation: Citation }
  | { type: "notice"; code: string; message: string }
  | { type: "done"; dropped_citations: number; retrieved: number; usage: Usage }
  | { type: "error"; message: string };

export interface ChatMessage {
  role: "user" | "assistant";
  content: string;
}

export interface InboundMessage {
  messages: ChatMessage[];
}

/** Where an adapter writes platform output (an SSE response, a Telegram chat, ...). */
export interface DeliveryTarget {
  write(chunk: string): Promise<unknown>;
}

export interface ChannelAdapter {
  /** Platform event -> normalized message, or null when it is not a valid inbound message. */
  parseInbound(event: unknown): Promise<InboundMessage | null>;
  /** Normalized streamed answer -> platform output. */
  deliver(target: DeliveryTarget, answer: AsyncIterable<AnswerEvent>): Promise<void>;
}
