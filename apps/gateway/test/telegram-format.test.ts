import { describe, expect, it } from "vitest";
import { buildFinalParts, escapeHtml, formatTimestamp, splitText } from "../src/telegram/format.js";

describe("escapeHtml", () => {
  it("escapes the three characters Telegram HTML reserves", () => {
    expect(escapeHtml(`<b>"a" & 'b'</b>`)).toBe(`&lt;b&gt;"a" &amp; 'b'&lt;/b&gt;`);
  });
});

describe("formatTimestamp", () => {
  it.each([
    [0, "00:00"],
    [5, "00:05"],
    [75, "01:15"],
    [3599, "59:59"],
    [3605, "60:05"],
    [75.9, "01:15"],
    [-4, "00:00"],
  ])("%s -> %s", (s, text) => expect(formatTimestamp(s)).toBe(text));
});

describe("splitText", () => {
  it("keeps short text whole", () => expect(splitText("hello", 10)).toEqual(["hello"]));

  it("prefers paragraph, line and word boundaries", () => {
    expect(splitText("aaaa bbbb cccc", 9)).toEqual(["aaaa bbbb", "cccc"]);
    expect(splitText("aaaa bbbbb", 8)).toEqual(["aaaa", "bbbbb"]);
    expect(splitText("aaaa\nbbbb ccc", 8)).toEqual(["aaaa", "bbbb ccc"]);
    expect(splitText("aa\n\nbbbbbb", 8)).toEqual(["aa", "bbbbbb"]);
  });

  it("hard-cuts a word longer than the limit", () => {
    expect(splitText("abcdefghij", 4)).toEqual(["abcd", "efgh", "ij"]);
  });

  it("measures the escaped length", () => {
    const parts = splitText("<<<<<<<<", 12); // each < becomes &lt; (4 chars)
    expect(parts).toEqual(["<<<", "<<<", "<<"]);
  });

  it("never cuts a surrogate pair", () => {
    const parts = splitText("😀😀😀", 3);
    expect(parts.join("")).toBe("😀😀😀");
    for (const p of parts) expect([...p].length).toBe(p.length / 2);
  });
});

describe("buildFinalParts", () => {
  const c = (n: number, id: string, title: string | null, start_s: number) => ({
    n,
    video_youtube_id: id,
    title: title as string,
    quote: "q",
    start_s,
    url: "ignored",
  });

  it("returns just the escaped text without citations", () => {
    expect(buildFinalParts("a & b", [])).toEqual(["a &amp; b"]);
  });

  it("orders citations by n, drops duplicates and falls back to the video id for a missing title", () => {
    const out = buildFinalParts("t", [c(2, "bbbbbbbbbbb", null, 9), c(1, "aaaaaaaaaaa", "A", 61), c(1, "aaaaaaaaaaa", "A", 61)]);
    expect(out).toEqual([
      't\n\n<a href="https://youtu.be/aaaaaaaaaaa?t=61">[1] A · 01:01</a>\n<a href="https://youtu.be/bbbbbbbbbbb?t=9">[2] bbbbbbbbbbb · 00:09</a>',
    ]);
  });

  it("skips a citation whose video id is not a YouTube id", () => {
    expect(buildFinalParts("t", [c(1, 'x"><script>', "Bad", 1)])).toEqual(["t"]);
  });

  it("moves the citation list to a follow-up message when it does not fit", () => {
    const text = "w ".repeat(2040).trim(); // 4079 chars
    const parts = buildFinalParts(text, [c(1, "aaaaaaaaaaa", "A fairly long video title", 1)]);
    expect(parts).toHaveLength(2);
    expect(parts[0]).toBe(text);
    expect(parts[1]).toContain("[1] A fairly long video title · 00:01");
    for (const p of parts) expect(p.length).toBeLessThanOrEqual(4096);
  });

  it("splits long text in several parts, each within 4,096 characters", () => {
    const parts = buildFinalParts("x".repeat(10_000), []);
    expect(parts.map((p) => p.length)).toEqual([4096, 4096, 1808]);
  });
});
