import type { Citation } from "../adapters/types.js";

export const MAX_MESSAGE_CHARS = 4096;
const MAX_TITLE_CHARS = 200;
const YOUTUBE_ID = /^[A-Za-z0-9_-]{11}$/;

/** Escapes what Telegram's HTML parse mode reserves. */
export function escapeHtml(text: string): string {
  return text.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");
}

export function formatTimestamp(seconds: number): string {
  const total = Math.max(0, Math.floor(seconds));
  const pad = (n: number) => String(n).padStart(2, "0");
  return `${pad(Math.floor(total / 60))}:${pad(total % 60)}`;
}

const escapedLength = (ch: string) => (ch === "&" ? 5 : ch === "<" || ch === ">" ? 4 : ch.length);

/**
 * Splits raw text into pieces whose escaped form is at most `limit` characters, breaking at a
 * paragraph, line or word boundary when one is available and never inside a surrogate pair.
 */
export function splitText(text: string, limit: number = MAX_MESSAGE_CHARS): string[] {
  const parts: string[] = [];
  let rest = text;
  while (rest.length > 0) {
    let used = 0;
    let end = 0;
    for (const ch of rest) {
      const n = escapedLength(ch);
      if (used + n > limit) break;
      used += n;
      end += ch.length;
    }
    if (end >= rest.length) {
      parts.push(rest);
      break;
    }
    const window = rest.slice(0, end);
    // A whitespace right after the window is already a clean boundary; otherwise the strongest one inside it.
    const cut = /\s/.test(rest[end]!)
      ? end
      : [window.lastIndexOf("\n\n"), window.lastIndexOf("\n"), window.lastIndexOf(" ")].find((i) => i > 0) ?? -1;
    if (cut > 0) {
      parts.push(window.slice(0, cut).trimEnd());
      rest = rest.slice(cut).replace(/^\s+/, "");
    } else {
      parts.push(window);
      rest = rest.slice(end);
    }
  }
  return parts;
}

const BOLD = /(?<![\w*])(\*\*|__)(?=\S)(.+?)(?<=\S)\1(?![\w*])/g;
const ITALIC_STAR = /(?<![\w*])\*(?=[^\s*])(.+?)(?<=[^\s*])\*(?![\w*])/g;
const ITALIC_UNDERSCORE = /(?<![\w])_(?=[^\s_])(.+?)(?<=[^\s_])_(?![\w])/g;
const CODE_SPAN = /`([^`]+)`/g;

/** Italic over already-escaped text that holds no tags yet; unpaired markers stay literal. */
const italic = (text: string) => text.replace(ITALIC_STAR, "<i>$1</i>").replace(ITALIC_UNDERSCORE, "<i>$1</i>");

/** Bold spans first; the text around and inside each span gets italic on its own, so tags never cross. */
function emphasis(text: string): string {
  let out = "";
  let last = 0;
  for (const m of text.matchAll(BOLD)) {
    out += italic(text.slice(last, m.index)) + `<b>${italic(m[2]!)}</b>`;
    last = m.index + m[0].length;
  }
  return out + italic(text.slice(last));
}

function convertLine(line: string): string {
  const bulleted = escapeHtml(line).replace(/^(\s*)[*-] +/, "$1• ");
  let out = "";
  let last = 0;
  for (const m of bulleted.matchAll(CODE_SPAN)) {
    out += emphasis(bulleted.slice(last, m.index)) + `<code>${m[1]}</code>`;
    last = m.index + m[0].length;
  }
  return out + emphasis(bulleted.slice(last));
}

/**
 * Answer text to Telegram HTML. Everything is escaped first, so the only tags in the output are the
 * <b>, <i> and <code> built here; markers never span lines and unpaired ones stay literal.
 */
export function toTelegramHtml(text: string): string {
  return text.split("\n").map(convertLine).join("\n");
}

/**
 * Splits raw text, then converts each piece, so a tag is never cut or left open across messages (a
 * span cut by the split just shows its markers literally). Tags can make a piece longer than its
 * escaped form, so the split budget shrinks by the overflow until every converted piece fits.
 */
export function htmlParts(text: string, limit: number = MAX_MESSAGE_CHARS): string[] {
  let budget = limit;
  while (budget >= 64) {
    const parts = splitText(text, budget).map(toTelegramHtml);
    const over = Math.max(0, ...parts.map((p) => p.length)) - limit;
    if (over <= 0) return parts;
    budget -= over;
  }
  return splitText(text, limit).map(escapeHtml);
}

function citationLine(c: Citation): string | null {
  if (!YOUTUBE_ID.test(c.video_youtube_id)) return null;
  const seconds = Math.max(0, Math.floor(Number(c.start_s) || 0));
  const title = (c.title || c.video_youtube_id).slice(0, MAX_TITLE_CHARS);
  const label = escapeHtml(`[${c.n}] ${title} · ${formatTimestamp(seconds)}`);
  return `<a href="https://youtu.be/${c.video_youtube_id}?t=${seconds}">${label}</a>`;
}

/** Final HTML messages: the answer, then the citation list, each message within Telegram's limit. */
export function buildFinalParts(answer: string, citations: Citation[]): string[] {
  const parts = htmlParts(answer.trim());
  const seen = new Set<number>();
  const lines = [...citations]
    .sort((a, b) => a.n - b.n)
    .filter((c) => !seen.has(c.n) && seen.add(c.n))
    .map(citationLine)
    .filter((l): l is string => l !== null);
  if (lines.length === 0) return parts.length > 0 ? parts : [""];

  const last = parts.at(-1);
  const withList = last === undefined ? lines.join("\n") : `${last}\n\n${lines.join("\n")}`;
  if (withList.length <= MAX_MESSAGE_CHARS) return [...parts.slice(0, -1), withList];

  let current = "";
  for (const line of lines) {
    const next = current ? `${current}\n${line}` : line;
    if (next.length <= MAX_MESSAGE_CHARS) {
      current = next;
    } else {
      parts.push(current);
      current = line;
    }
  }
  parts.push(current);
  return parts;
}
