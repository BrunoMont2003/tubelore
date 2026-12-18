import { describe, expect, it } from "vitest";
import { buildFinalParts, escapeHtml, formatTimestamp, htmlParts, splitText, toTelegramHtml } from "../src/telegram/format.js";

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

/** Tags must close in order and nothing but the allowed tags may appear. */
function expectValidHtml(html: string) {
  const stack: string[] = [];
  for (const m of html.matchAll(/<(\/?)([a-z]+)([^>]*)>/g)) {
    const [, close, name] = m;
    expect(["b", "i", "code", "a"]).toContain(name);
    if (close) expect(stack.pop()).toBe(name);
    else stack.push(name!);
  }
  expect(stack).toEqual([]);
  expect(html.replace(/<[^>]*>/g, "")).not.toMatch(/[<>]/);
  expect(html.replace(/<[^>]*>/g, "").replace(/&(amp|lt|gt);/g, "")).not.toContain("&");
}

describe("toTelegramHtml", () => {
  it.each([
    ["**bold**", "<b>bold</b>"],
    ["__bold__", "<b>bold</b>"],
    ["*it*", "<i>it</i>"],
    ["_it_", "<i>it</i>"],
    ["`x`", "<code>x</code>"],
    ["1.  **Construcción de una vertical de poder:** Putin", "1.  <b>Construcción de una vertical de poder:</b> Putin"],
    ["a **b** and *c* and `d`", "a <b>b</b> and <i>c</i> and <code>d</code>"],
    ["***both***", "<b><i>both</i></b>"],
    ["**a *b* c**", "<b>a <i>b</i> c</b>"],
  ])("%s", (input, out) => expect(toTelegramHtml(input)).toBe(out));

  it("escapes before converting, so model tags stay inert", () => {
    expect(toTelegramHtml("<b>x</b> & **y**")).toBe("&lt;b&gt;x&lt;/b&gt; &amp; <b>y</b>");
    expect(toTelegramHtml("**<script>**")).toBe("<b>&lt;script&gt;</b>");
    expect(toTelegramHtml("`<i>`")).toBe("<code>&lt;i&gt;</code>");
  });

  it("keeps unpaired and degenerate markers literal", () => {
    expect(toTelegramHtml("**unclosed")).toBe("**unclosed");
    expect(toTelegramHtml("****")).toBe("****");
    expect(toTelegramHtml("** spaced **")).toBe("** spaced **");
    expect(toTelegramHtml("`open")).toBe("`open");
    expect(toTelegramHtml("*")).toBe("*");
  });

  it("never produces crossing tags from interleaved markers", () => {
    const out = toTelegramHtml("**a *b** c*");
    expectValidHtml(out);
    expect(out).toBe("<b>a *b</b> c*");
  });

  it("leaves math, snake_case and intraword underscores alone", () => {
    expect(toTelegramHtml("2*3*4 = 24")).toBe("2*3*4 = 24");
    expect(toTelegramHtml("5 * 3 * 2")).toBe("5 * 3 * 2");
    expect(toTelegramHtml("use snake_case_name here")).toBe("use snake_case_name here");
    expect(toTelegramHtml("__init__ and my_var_2")).toBe("<b>init</b> and my_var_2");
  });

  it("does not convert markers inside code spans", () => {
    expect(toTelegramHtml("`**x**` and **y**")).toBe("<code>**x**</code> and <b>y</b>");
  });

  it("never spans lines", () => {
    expect(toTelegramHtml("**a\nb**")).toBe("**a\nb**");
    expect(toTelegramHtml("*a\nb*")).toBe("*a\nb*");
    expect(toTelegramHtml("`a\nb`")).toBe("`a\nb`");
  });

  it("turns leading list bullets into •", () => {
    expect(toTelegramHtml("* one\n- two\n  * nested\n**bold** line")).toBe("• one\n• two\n  • nested\n<b>bold</b> line");
    expect(toTelegramHtml("a - b * c")).toBe("a - b * c");
  });

  it("leaves citation markers untouched", () => {
    expect(toTelegramHtml("He said **so** [1][2]. *Really* [3]")).toBe("He said <b>so</b> [1][2]. <i>Really</i> [3]");
  });

  it("always yields valid HTML on hostile input", () => {
    for (const s of ["**a *b** c*", "*a **b* c**", "`**`**`", "__a_*b*_a__", "<b>**x**</i>", "***", "_*_*_", "**`a`**", "&**&amp;**"]) {
      expectValidHtml(toTelegramHtml(s));
    }
  });
});

describe("htmlParts", () => {
  it("converts after splitting raw text, then re-splits with a smaller budget when tags push a part over the limit", () => {
    // Every word is bold: each "**w**" adds 3 characters once converted.
    const text = Array.from({ length: 2000 }, () => "**w**").join(" ");
    const parts = htmlParts(text);
    expect(parts.length).toBeGreaterThan(1);
    for (const p of parts) {
      expect(p.length).toBeLessThanOrEqual(4096);
      expectValidHtml(p);
    }
    expect(parts.join(" ").match(/<b>w<\/b>/g)).toHaveLength(2000);
  });

  it("keeps parts valid when a long bold span crosses the boundary", () => {
    const text = `intro **${"word ".repeat(1200).trim()}** outro`;
    const parts = htmlParts(text);
    expect(parts.length).toBeGreaterThan(1);
    for (const p of parts) {
      expect(p.length).toBeLessThanOrEqual(4096);
      expectValidHtml(p);
    }
  });
});

describe("buildFinalParts markdown", () => {
  it("renders emphasis in the final text and keeps the citation link intact", () => {
    const out = buildFinalParts("**Hi** there", [{ n: 1, video_youtube_id: "aaaaaaaaaaa", title: "A_b_", quote: "q", start_s: 1, url: "" }]);
    expect(out).toEqual(['<b>Hi</b> there\n\n<a href="https://youtu.be/aaaaaaaaaaa?t=1">[1] A_b_ · 00:01</a>']);
  });
});
