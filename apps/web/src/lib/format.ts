import type { Citation } from "./types";

export function formatTimestamp(totalSeconds: number): string {
  const s = Math.max(0, Math.floor(totalSeconds));
  const minutes = Math.floor(s / 60);
  const seconds = s % 60;
  return `${minutes}:${String(seconds).padStart(2, "0")}`;
}

export type TextPart = { kind: "text"; text: string } | { kind: "ref"; n: number };

/** Splits answer text into plain text and `[n]` references that match a known citation. */
export function splitReferences(text: string, known: ReadonlySet<number>): TextPart[] {
  const parts: TextPart[] = [];
  let buffer = "";
  let last = 0;
  for (const m of text.matchAll(/\[(\d+)\]/g)) {
    const n = Number(m[1]);
    if (!known.has(n)) continue;
    buffer += text.slice(last, m.index);
    if (buffer) parts.push({ kind: "text", text: buffer });
    buffer = "";
    parts.push({ kind: "ref", n });
    last = m.index + m[0].length;
  }
  buffer += text.slice(last);
  if (buffer) parts.push({ kind: "text", text: buffer });
  return parts;
}

const MONTHS = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];

/** `Mar 2024` for an ISO date; null when missing or unparseable. Uses UTC so the month never shifts with the timezone. */
export function formatMonthYear(iso: string | null | undefined): string | null {
  if (!iso) return null;
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return null;
  return `${MONTHS[d.getUTCMonth()]} ${d.getUTCFullYear()}`;
}

export interface VideoGroup {
  videoId: string;
  title: string;
  channel: string | null;
  publishedAt: string | null;
  /** 0-based first-appearance index of the channel among the groups; null without a channel. */
  channelIndex: number | null;
  citations: Citation[];
}

/** Groups citations by video in first-appearance order; each group takes the first channel/date it sees. */
export function groupByVideo(citations: readonly Citation[]): VideoGroup[] {
  const groups = new Map<string, VideoGroup>();
  const channels = new Map<string, number>();
  for (const c of citations) {
    let g = groups.get(c.video_youtube_id);
    if (!g) {
      g = { videoId: c.video_youtube_id, title: c.title, channel: null, publishedAt: null, channelIndex: null, citations: [] };
      groups.set(c.video_youtube_id, g);
    }
    if (!g.channel && c.channel) g.channel = c.channel;
    if (!g.publishedAt && c.published_at) g.publishedAt = c.published_at;
    g.citations.push(c);
  }
  for (const g of groups.values()) {
    if (!g.channel) continue;
    if (!channels.has(g.channel)) channels.set(g.channel, channels.size);
    g.channelIndex = channels.get(g.channel)!;
  }
  return [...groups.values()];
}

/** `channel · Mon YYYY · N quotes`, leaving out the parts that are missing. */
export function videoMeta(g: VideoGroup, withDate = true): string {
  const n = g.citations.length;
  return [g.channel, withDate ? formatMonthYear(g.publishedAt) : null, `${n} ${n === 1 ? "quote" : "quotes"}`]
    .filter(Boolean)
    .join(" · ");
}
