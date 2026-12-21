import { describe, expect, it } from "vitest";
import { parseInline, parseMarkdown } from "../src/lib/markdown";

const t = (text: string) => ({ kind: "text", text });

describe("parseMarkdown blocks", () => {
  it("splits paragraphs on blank lines and keeps single newlines inside", () => {
    expect(parseMarkdown("one\ntwo\n\nthree")).toEqual([
      { kind: "paragraph", children: [t("one\ntwo")] },
      { kind: "paragraph", children: [t("three")] },
    ]);
  });

  it.each(["*", "-", "+"])("parses %s bullets", (m) => {
    expect(parseMarkdown(`${m} a\n${m} b`)).toEqual([
      { kind: "list", ordered: false, start: 1, items: [[t("a")], [t("b")]] },
    ]);
  });

  it("parses numbered lists keeping the first number", () => {
    expect(parseMarkdown("3. a\n4. b")).toEqual([{ kind: "list", ordered: true, start: 3, items: [[t("a")], [t("b")]] }]);
  });

  it("ends a list at a blank line and starts a new one when the kind changes", () => {
    const blocks = parseMarkdown("- a\n\n- b\n1. c");
    expect(blocks.map((b) => b.kind === "list" && b.ordered)).toEqual([false, false, true]);
  });

  it("appends indented continuation lines to the list item", () => {
    expect(parseMarkdown("- a\n  more")).toEqual([{ kind: "list", ordered: false, start: 1, items: [[t("a\nmore")]] }]);
  });

  it("separates a list from the paragraph before it", () => {
    expect(parseMarkdown("Intro:\n* a").map((b) => b.kind)).toEqual(["paragraph", "list"]);
  });

  it.each(["# T", "## T", "### T"])("renders %s as a heading", (src) => {
    expect(parseMarkdown(src)).toEqual([{ kind: "heading", children: [t("T")] }]);
  });

  it("leaves #### and unknown syntax as paragraph text", () => {
    expect(parseMarkdown("#### T")).toEqual([{ kind: "paragraph", children: [t("#### T")] }]);
    expect(parseMarkdown("> quote")).toEqual([{ kind: "paragraph", children: [t("> quote")] }]);
  });

  it("returns nothing for empty text", () => {
    expect(parseMarkdown("")).toEqual([]);
  });

  it("handles a partial list marker while streaming", () => {
    expect(() => parseMarkdown("* ")).not.toThrow();
    expect(parseMarkdown("text\n* a\n* **par")).toHaveLength(2);
  });
});

describe("parseInline", () => {
  it("parses bold, italic with * and _, and code", () => {
    expect(parseInline("a **b** *c* _d_ `e`")).toEqual([
      t("a "),
      { kind: "bold", children: [t("b")] },
      t(" "),
      { kind: "italic", children: [t("c")] },
      t(" "),
      { kind: "italic", children: [t("d")] },
      t(" "),
      { kind: "code", text: "e" },
    ]);
  });

  it("keeps citation markers as text inside bold", () => {
    expect(parseInline("**fact [1]**")).toEqual([{ kind: "bold", children: [t("fact [1]")] }]);
  });

  it("keeps an unclosed ** as text until it closes", () => {
    expect(parseInline("a **b")).toEqual([t("a **b")]);
    expect(parseInline("a **b**")).toEqual([t("a "), { kind: "bold", children: [t("b")] }]);
  });

  it("keeps unclosed italic and code as text", () => {
    expect(parseInline("a *b")).toEqual([t("a *b")]);
    expect(parseInline("a `b")).toEqual([t("a `b")]);
  });

  it("does not italicize snake_case or spaced asterisks", () => {
    expect(parseInline("snake_case_name")).toEqual([t("snake_case_name")]);
    expect(parseInline("2 * 3 * 4")).toEqual([t("2 * 3 * 4")]);
  });

  it("does not interpret markup inside code", () => {
    expect(parseInline("`**x**`")).toEqual([{ kind: "code", text: "**x**" }]);
  });

  it("keeps HTML as plain text", () => {
    expect(parseInline("<img src=x onerror=alert(1)>")).toEqual([t("<img src=x onerror=alert(1)>")]);
  });

  it("nests italic inside bold", () => {
    expect(parseInline("**a *b* c**")).toEqual([
      { kind: "bold", children: [t("a "), { kind: "italic", children: [t("b")] }, t(" c")] },
    ]);
  });
});
