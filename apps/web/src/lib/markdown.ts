/** Small Markdown subset for answers: parsed to a tree, never to an HTML string. */

export type Inline =
  | { kind: "text"; text: string }
  | { kind: "bold"; children: Inline[] }
  | { kind: "italic"; children: Inline[] }
  | { kind: "code"; text: string };

export type Block =
  | { kind: "paragraph"; children: Inline[] }
  | { kind: "heading"; children: Inline[] }
  | { kind: "list"; ordered: boolean; start: number; items: Inline[][] };

const BULLET = /^ {0,3}[*+-]\s+(.*)$/;
const NUMBERED = /^ {0,3}(\d{1,9})[.)]\s+(.*)$/;
const HEADING = /^ {0,3}#{1,3}\s+(.*)$/;

function push(out: Inline[], node: Inline): void {
  const last = out[out.length - 1];
  if (node.kind === "text" && last?.kind === "text") last.text += node.text;
  else out.push(node);
}

const isSpace = (c: string | undefined) => c === undefined || /\s/.test(c);
const isWord = (c: string | undefined) => c !== undefined && /[\p{L}\p{N}]/u.test(c);

/** Index of the closing single `*` or `_` for an emphasis opened at `open`, or -1. */
function closeEmphasis(s: string, open: number): number {
  const c = s[open]!;
  if (isSpace(s[open + 1]) || s[open + 1] === c) return -1;
  if (c === "_" && isWord(s[open - 1])) return -1;
  for (let j = open + 2; j < s.length; j++) {
    if (s[j] !== c) continue;
    if (s[j + 1] === c) {
      j++;
      continue;
    }
    if (isSpace(s[j - 1])) continue;
    if (c === "_" && isWord(s[j + 1])) continue;
    return j;
  }
  return -1;
}

/** Parses inline spans; an opener without its closer stays literal text (safe while streaming). */
export function parseInline(s: string): Inline[] {
  const out: Inline[] = [];
  let i = 0;
  while (i < s.length) {
    const c = s[i]!;
    if (c === "`") {
      const end = s.indexOf("`", i + 1);
      if (end > i + 1) {
        push(out, { kind: "code", text: s.slice(i + 1, end) });
        i = end + 1;
        continue;
      }
    } else if (c === "*" && s[i + 1] === "*") {
      const end = s.indexOf("**", i + 2);
      if (end > i + 2 && !isSpace(s[i + 2]) && !isSpace(s[end - 1])) {
        push(out, { kind: "bold", children: parseInline(s.slice(i + 2, end)) });
        i = end + 2;
        continue;
      }
      push(out, { kind: "text", text: "**" });
      i += 2;
      continue;
    } else if (c === "*" || c === "_") {
      const end = closeEmphasis(s, i);
      if (end > 0) {
        push(out, { kind: "italic", children: parseInline(s.slice(i + 1, end)) });
        i = end + 1;
        continue;
      }
    }
    push(out, { kind: "text", text: c });
    i++;
  }
  return out;
}

/** Splits text into paragraphs, lists and headings; unknown syntax stays paragraph text. */
export function parseMarkdown(text: string): Block[] {
  const blocks: Block[] = [];
  let para: string[] = [];
  let list: Extract<Block, { kind: "list" }> | null = null;
  let item: string[] = [];

  const flushItem = () => {
    if (list && item.length > 0) list.items.push(parseInline(item.join("\n")));
    item = [];
  };
  const flushList = () => {
    flushItem();
    list = null;
  };
  const flushPara = () => {
    if (para.length > 0) blocks.push({ kind: "paragraph", children: parseInline(para.join("\n")) });
    para = [];
  };

  for (const line of text.replace(/\r\n?/g, "\n").split("\n")) {
    if (line.trim() === "") {
      flushPara();
      flushList();
      continue;
    }
    const bullet = BULLET.exec(line);
    const numbered = bullet ? null : NUMBERED.exec(line);
    if (bullet || numbered) {
      const ordered = numbered !== null;
      flushPara();
      if (list && list.ordered !== ordered) flushList();
      if (!list) {
        list = { kind: "list", ordered, start: numbered ? Number(numbered[1]) : 1, items: [] };
        blocks.push(list);
      }
      flushItem();
      item = [(bullet ?? numbered)![bullet ? 1 : 2]!];
      continue;
    }
    const heading = HEADING.exec(line);
    if (heading) {
      flushPara();
      flushList();
      blocks.push({ kind: "heading", children: parseInline(heading[1]!) });
      continue;
    }
    if (list && /^\s/.test(line)) {
      item.push(line.trim());
      continue;
    }
    flushList();
    para.push(line);
  }
  flushPara();
  flushList();
  return blocks;
}
