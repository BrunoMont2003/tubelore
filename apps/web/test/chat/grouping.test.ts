import { describe, expect, it } from "vitest";
import { formatMonthYear, groupByVideo, videoMeta } from "../../src/lib/format";

describe("formatMonthYear", () => {
  it("formats an ISO date as Mon YYYY in UTC", () => {
    expect(formatMonthYear("2024-03-01T00:00:00Z")).toBe("Mar 2024");
    expect(formatMonthYear("2024-12-31T23:59:59Z")).toBe("Dec 2024");
  });
  it.each([null, undefined, "", "nope"])("returns null for %s", (v) => expect(formatMonthYear(v)).toBeNull());
});

describe("groupByVideo", () => {
  const c = (n: number, v: string, extra: object = {}) => ({
    n, video_youtube_id: v, title: `T-${v}`, quote: "q", start_s: n, url: `u${n}`, ...extra,
  });

  it("groups by video in first-appearance order and numbers channels by first appearance", () => {
    const g = groupByVideo([
      c(1, "a", { channel: "Zed" }),
      c(2, "b", { channel: "Yan" }),
      c(3, "a", { channel: "Zed" }),
      c(4, "c", { channel: "Zed" }),
    ]);
    expect(g.map((x) => x.videoId)).toEqual(["a", "b", "c"]);
    expect(g.map((x) => x.citations.map((y) => y.n))).toEqual([[1, 3], [2], [4]]);
    expect(g.map((x) => x.channelIndex)).toEqual([0, 1, 0]);
  });

  it("leaves channel and date empty when missing", () => {
    const [g] = groupByVideo([c(1, "a")]);
    expect(g).toMatchObject({ channel: null, publishedAt: null, channelIndex: null });
  });
});

describe("videoMeta", () => {
  const base = { videoId: "a", title: "t", channelIndex: null, citations: [{}, {}] as never };
  it("joins channel, month and quote count", () => {
    expect(videoMeta({ ...base, channel: "Zed", publishedAt: "2024-03-05T00:00:00Z" })).toBe("Zed · Mar 2024 · 2 quotes");
  });
  it("omits missing parts and singularizes", () => {
    expect(videoMeta({ ...base, channel: null, publishedAt: null, citations: [{}] as never })).toBe("1 quote");
    expect(videoMeta({ ...base, channel: "Zed", publishedAt: null })).toBe("Zed · 2 quotes");
  });
});
