/** TypeScript port of the worker's `parse_ref` (services/worker/src/tubelore_worker/youtube.py). */
export interface SourceRef {
  kind: "channel" | "playlist" | "video";
  ref: string;
}

export type ParsedRef = { ok: true; source: SourceRef } | { ok: false; message: string };

const VIDEO_ID = /^[A-Za-z0-9_-]{11}$/;
const CHANNEL_ID = /^UC[A-Za-z0-9_-]{22}$/;
const PLAYLIST_ID = /^(PL|UU|OL|FL)[A-Za-z0-9_-]{10,}$/;
const YT_HOSTS = new Set(["youtube.com", "www.youtube.com", "m.youtube.com", "music.youtube.com", "youtu.be"]);

/** Python `repr` of a str, so messages match the worker's `{text!r}`. */
function pyRepr(text: string): string {
  const quote = text.includes("'") && !text.includes('"') ? '"' : "'";
  let out = "";
  for (const ch of text) {
    if (ch === "\\") out += "\\\\";
    else if (ch === quote) out += `\\${quote}`;
    else if (ch === "\n") out += "\\n";
    else if (ch === "\r") out += "\\r";
    else if (ch === "\t") out += "\\t";
    else if (ch < " " || ch === "\x7f") out += `\\x${ch.charCodeAt(0).toString(16).padStart(2, "0")}`;
    else out += ch;
  }
  return quote + out + quote;
}

const ok = (kind: SourceRef["kind"], ref: string): ParsedRef => ({ ok: true, source: { kind, ref } });

/** Detect what a user-supplied reference points at. */
export function parseRef(input: string): ParsedRef {
  const text = input.trim();
  const bad: ParsedRef = { ok: false, message: `unrecognized YouTube reference: ${pyRepr(text)}` };
  if (text.startsWith("@") && text.length > 1 && !text.includes("/")) return ok("channel", text);
  if (!text.includes("://")) {
    if (VIDEO_ID.test(text)) return ok("video", text);
    if (CHANNEL_ID.test(text)) return ok("channel", text);
    if (PLAYLIST_ID.test(text)) return ok("playlist", text);
    return bad;
  }
  let url: URL;
  try {
    url = new URL(text);
  } catch {
    return bad;
  }
  if (!YT_HOSTS.has(url.hostname)) return bad;
  const parts = url.pathname.split("/").filter(Boolean);
  const first = (name: string) => url.searchParams.getAll(name).find((v) => v !== "");
  if (url.hostname === "youtu.be" && parts[0] !== undefined && VIDEO_ID.test(parts[0])) return ok("video", parts[0]);
  if (parts[0]?.startsWith("@")) return ok("channel", parts[0]);
  if (parts.length >= 2 && parts[0] === "channel") return ok("channel", parts[1]!);
  if (parts.length >= 2 && (parts[0] === "c" || parts[0] === "user")) return ok("channel", parts.slice(0, 2).join("/"));
  if (parts.length === 1 && parts[0] === "playlist" && first("list")) return ok("playlist", first("list")!);
  if (parts.length === 1 && parts[0] === "watch" && first("v")) return ok("video", first("v")!);
  if (
    parts.length >= 2 &&
    (parts[0] === "shorts" || parts[0] === "live" || parts[0] === "embed") &&
    VIDEO_ID.test(parts[1]!)
  ) {
    return ok("video", parts[1]!);
  }
  return bad;
}
