import { render, screen, within } from "@testing-library/react";
import { describe, expect, it } from "vitest";
import { EvidencePanel } from "../../src/components/chat/EvidencePanel";
import type { Citation } from "../../src/lib/types";

const cites: Citation[] = [
  { n: 1, video_youtube_id: "a", title: "First video", quote: "words one", start_s: 724, url: "https://y.test/a?t=724" },
  { n: 2, video_youtube_id: "b", title: "Second video", quote: "words two", start_s: 5, url: "https://y.test/b?t=5" },
];

const grouped: Citation[] = [
  { n: 1, video_youtube_id: "a", title: "Wall", quote: "q1", start_s: 922, url: "u1", channel: "Zunzunegui", published_at: "2024-03-10T00:00:00Z" },
  { n: 2, video_youtube_id: "b", title: "China", quote: "q2", start_s: 2239, url: "u2", channel: "Other", published_at: "2024-11-02T00:00:00Z" },
  { n: 3, video_youtube_id: "a", title: "Wall", quote: "q3", start_s: 924, url: "u3", channel: "Zunzunegui", published_at: "2024-03-10T00:00:00Z" },
  { n: 4, video_youtube_id: "c", title: "Third", quote: "q4", start_s: 1, url: "u4", channel: "Zunzunegui" },
];

describe("EvidencePanel", () => {
  it("shows a card per video with title, row per quote and a timestamp link", () => {
    render(<EvidencePanel citations={cites} active={null} />);
    expect(screen.getByRole("heading", { name: "Evidence" })).toBeInTheDocument();
    expect(screen.getByText("2 quotes from 2 videos")).toBeInTheDocument();
    const rows = screen.getAllByRole("listitem");
    expect(rows).toHaveLength(2);
    expect(rows[0]).toHaveTextContent("1");
    expect(rows[0]).toHaveTextContent("“words one”");
    expect(screen.getByRole("heading", { name: "First video" })).toBeInTheDocument();
    const link = within(rows[0]!).getByRole("link", { name: "Watch from 12:04" });
    expect(link).toHaveTextContent("12:04");
    expect(link).toHaveAttribute("href", "https://y.test/a?t=724");
    expect(link).toHaveAttribute("target", "_blank");
    expect(link).toHaveAttribute("rel", expect.stringContaining("noopener"));
    expect(within(rows[1]!).getByRole("link", { name: "Watch from 0:05" })).toBeInTheDocument();
  });

  it("groups quotes of one video in first-appearance order", () => {
    render(<EvidencePanel citations={grouped} active={null} />);
    expect(screen.getByText("4 quotes from 3 videos")).toBeInTheDocument();
    const cards = screen.getAllByRole("region");
    expect(cards.map((c) => within(c).getByRole("heading").textContent)).toEqual(["Wall", "China", "Third"]);
    expect(within(cards[0]!).getAllByRole("listitem").map((r) => r.textContent)).toEqual([
      expect.stringContaining("q1"),
      expect.stringContaining("q3"),
    ]);
  });

  it("shows channel, month and quote count, omitting missing parts", () => {
    render(<EvidencePanel citations={grouped} active={null} />);
    expect(screen.getByText("Zunzunegui · Mar 2024 · 2 quotes")).toBeInTheDocument();
    expect(screen.getByText("Other · Nov 2024 · 1 quote")).toBeInTheDocument();
    expect(screen.getByText("Zunzunegui · 1 quote")).toBeInTheDocument();
    render(<EvidencePanel citations={[cites[0]!]} active={null} />);
    expect(screen.getByText("1 quote")).toBeInTheDocument();
  });

  it("colours the avatar by channel first appearance and shows the initial", () => {
    render(<EvidencePanel citations={grouped} active={null} />);
    const avatars = screen.getAllByText(/^[A-Z]$/);
    expect(avatars.map((a) => a.textContent)).toEqual(["Z", "O", "Z"]);
    expect(avatars.map((a) => /bg-channel-(\d)/.exec(a.className)![1])).toEqual(["1", "2", "1"]);
  });

  it("singularizes the header for one quote from one video", () => {
    render(<EvidencePanel citations={[cites[0]!]} active={null} />);
    expect(screen.getByText("1 quote from 1 video")).toBeInTheDocument();
  });

  it("shows an empty state without citations", () => {
    render(<EvidencePanel citations={[]} active={null} />);
    expect(screen.getByText("Citations from the latest answer appear here.")).toBeInTheDocument();
    expect(screen.queryByRole("listitem")).not.toBeInTheDocument();
  });

  it("marks only the active quote row", () => {
    render(<EvidencePanel citations={cites} active={2} />);
    const rows = screen.getAllByRole("listitem");
    expect(rows[0]).not.toHaveAttribute("data-active");
    expect(rows[1]).toHaveAttribute("data-active", "true");
  });
});
