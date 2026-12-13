import { describe, expect, it } from "vitest";
import { formatTimestamp, splitReferences } from "../src/lib/format";

describe("formatTimestamp", () => {
  it.each([
    [0, "0:00"],
    [5, "0:05"],
    [65, "1:05"],
    [599.9, "9:59"],
    [3600, "60:00"],
    [3725, "62:05"],
  ])("%s -> %s", (s, out) => expect(formatTimestamp(s)).toBe(out));
});

describe("splitReferences", () => {
  it("splits text around [n] references that have a known citation", () => {
    expect(splitReferences("A [1] and B[2].", new Set([1, 2]))).toEqual([
      { kind: "text", text: "A " },
      { kind: "ref", n: 1 },
      { kind: "text", text: " and B" },
      { kind: "ref", n: 2 },
      { kind: "text", text: "." },
    ]);
  });

  it("leaves unknown references as plain text", () => {
    expect(splitReferences("see [3]", new Set([1]))).toEqual([{ kind: "text", text: "see [3]" }]);
  });

  it("returns a single text part when there are no references", () => {
    expect(splitReferences("plain", new Set())).toEqual([{ kind: "text", text: "plain" }]);
  });
});
