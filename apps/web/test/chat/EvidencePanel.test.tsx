import { render, screen, within } from "@testing-library/react";
import { describe, expect, it } from "vitest";
import { EvidencePanel } from "../../src/components/chat/EvidencePanel";
import type { Citation } from "../../src/lib/types";

const cites: Citation[] = [
  { n: 1, video_youtube_id: "a", title: "First video", quote: "words one", start_s: 724, url: "https://y.test/a?t=724" },
  { n: 2, video_youtube_id: "b", title: "Second video", quote: "words two", start_s: 5, url: "https://y.test/b?t=5" },
];

describe("EvidencePanel", () => {
  it("lists a card per citation with number, title, quote and a watch link", () => {
    render(<EvidencePanel citations={cites} active={null} />);
    expect(screen.getByRole("heading", { name: "Evidence" })).toBeInTheDocument();
    expect(screen.getByText("2 quotes from your videos")).toBeInTheDocument();
    const items = screen.getAllByRole("listitem");
    expect(items).toHaveLength(2);
    expect(items[0]).toHaveTextContent("1");
    expect(within(items[0]!).getByRole("heading", { name: "First video" })).toBeInTheDocument();
    expect(items[0]).toHaveTextContent("“words one”");
    const link = within(items[0]!).getByRole("link", { name: /Watch from 12:04/ });
    expect(link).toHaveAttribute("href", "https://y.test/a?t=724");
    expect(link).toHaveAttribute("target", "_blank");
    expect(link).toHaveAttribute("rel", expect.stringContaining("noopener"));
    expect(within(items[1]!).getByRole("link", { name: /Watch from 0:05/ })).toBeInTheDocument();
  });

  it("singularizes the count for one quote", () => {
    render(<EvidencePanel citations={[cites[0]!]} active={null} />);
    expect(screen.getByText("1 quote from your videos")).toBeInTheDocument();
  });

  it("shows an empty state without citations", () => {
    render(<EvidencePanel citations={[]} active={null} />);
    expect(screen.getByText("Citations from the latest answer appear here.")).toBeInTheDocument();
    expect(screen.queryByRole("listitem")).not.toBeInTheDocument();
  });

  it("marks only the active card", () => {
    render(<EvidencePanel citations={cites} active={2} />);
    const items = screen.getAllByRole("listitem");
    expect(items[0]).not.toHaveAttribute("data-active");
    expect(items[1]).toHaveAttribute("data-active", "true");
  });
});
