import { describe, expect, it } from "vitest";
import { parseRef } from "../src/youtube.js";

describe("parseRef", () => {
  const accepted: Array<[string, { kind: string; ref: string }]> = [
    ["@JMZunzu", { kind: "channel", ref: "@JMZunzu" }],
    ["https://www.youtube.com/@Tom.Bidgood", { kind: "channel", ref: "@Tom.Bidgood" }],
    ["https://www.youtube.com/@Tom.Bidgood/videos", { kind: "channel", ref: "@Tom.Bidgood" }],
    ["https://youtube.com/channel/UCbyZDwTJjwFP28Sznqz5qYQ", { kind: "channel", ref: "UCbyZDwTJjwFP28Sznqz5qYQ" }],
    ["UCbyZDwTJjwFP28Sznqz5qYQ", { kind: "channel", ref: "UCbyZDwTJjwFP28Sznqz5qYQ" }],
    ["https://www.youtube.com/c/SomeName/videos", { kind: "channel", ref: "c/SomeName" }],
    ["https://www.youtube.com/user/SomeUser", { kind: "channel", ref: "user/SomeUser" }],
    ["https://www.youtube.com/playlist?list=PLabc123def456", { kind: "playlist", ref: "PLabc123def456" }],
    ["PLabc123def456", { kind: "playlist", ref: "PLabc123def456" }],
    ["https://www.youtube.com/watch?v=kIMoP25meEo", { kind: "video", ref: "kIMoP25meEo" }],
    ["https://www.youtube.com/watch?v=kIMoP25meEo&list=PLabc123def456", { kind: "video", ref: "kIMoP25meEo" }],
    ["https://m.youtube.com/watch?v=kIMoP25meEo", { kind: "video", ref: "kIMoP25meEo" }],
    ["https://youtu.be/kIMoP25meEo?t=5", { kind: "video", ref: "kIMoP25meEo" }],
    ["https://www.youtube.com/shorts/kIMoP25meEo", { kind: "video", ref: "kIMoP25meEo" }],
    ["https://www.youtube.com/live/kIMoP25meEo", { kind: "video", ref: "kIMoP25meEo" }],
    ["https://www.youtube.com/embed/kIMoP25meEo", { kind: "video", ref: "kIMoP25meEo" }],
    ["kIMoP25meEo", { kind: "video", ref: "kIMoP25meEo" }],
    ["  @JMZunzu \n", { kind: "channel", ref: "@JMZunzu" }],
  ];

  for (const [text, expected] of accepted) {
    it(`accepts ${JSON.stringify(text)}`, () => {
      expect(parseRef(text)).toEqual({ ok: true, source: expected });
    });
  }

  const rejected: Array<[string, string]> = [
    ["", "unrecognized YouTube reference: ''"],
    ["not a ref", "unrecognized YouTube reference: 'not a ref'"],
    ["https://example.com/@x", "unrecognized YouTube reference: 'https://example.com/@x'"],
    ["https://www.youtube.com/", "unrecognized YouTube reference: 'https://www.youtube.com/'"],
    ["@", "unrecognized YouTube reference: '@'"],
    ["@a/b", "unrecognized YouTube reference: '@a/b'"],
    ["https://www.youtube.com/watch?v=", "unrecognized YouTube reference: 'https://www.youtube.com/watch?v='"],
    ["http://", "unrecognized YouTube reference: 'http://'"],
    ["it's bad", `unrecognized YouTube reference: "it's bad"`],
  ];

  for (const [text, message] of rejected) {
    it(`rejects ${JSON.stringify(text)}`, () => {
      expect(parseRef(text)).toEqual({ ok: false, message });
    });
  }
});
