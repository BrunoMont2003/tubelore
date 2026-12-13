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
