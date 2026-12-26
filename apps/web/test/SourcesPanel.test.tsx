import { render, screen } from "@testing-library/react";
import { describe, expect, it } from "vitest";
import { SourcesPanel } from "../src/components/SourcesPanel";
import type { SourceProgress } from "../src/lib/types";

function source(over: Partial<SourceProgress> = {}): SourceProgress {
  return {
    id: "s1",
    kind: "channel",
    youtube_ref: "@JMZunzu",
    title: "Jose Manuel Zunzunegui",
    sync_enabled: true,
    last_synced_at: "2026-12-13T16:00:00.000Z",
    videos_total: 10,
    videos_indexed: 6,
    videos_pending: 2,
    videos_failed: 1,
    videos_no_captions: 1,
    skipped_videos: 0,
    videos_waiting_budget: 0,
    next_sync_at: "2026-12-14T16:00:00.000Z",
    ...over,
  };
}

describe("SourcesPanel", () => {
  it("shows indexed over total, percent done and a progress bar per source", () => {
    render(<SourcesPanel sources={[source()]} />);
    const item = screen.getByRole("listitem");
    expect(item).toHaveTextContent("Jose Manuel Zunzunegui");
    expect(item).toHaveTextContent("6 / 10 indexed");
    const bar = screen.getByRole("progressbar", { name: "Jose Manuel Zunzunegui progress" });
    // done = indexed + no captions: both are final states
    expect(bar).toHaveAttribute("aria-valuenow", "70");
  });

  it("lists pending, failed and no-caption counts only when non-zero", () => {
    render(<SourcesPanel sources={[source({ videos_pending: 0, videos_failed: 0, videos_no_captions: 3 })]} />);
    const item = screen.getByRole("listitem");
    expect(item).toHaveTextContent("3 without captions");
    expect(item).not.toHaveTextContent("pending");
    expect(item).not.toHaveTextContent("failed");
  });

  it("shows pending and failed counts while ingesting", () => {
    render(<SourcesPanel sources={[source()]} />);
    const item = screen.getByRole("listitem");
    expect(item).toHaveTextContent("2 pending");
    expect(item).toHaveTextContent("1 failed");
  });

  it("falls back to the YouTube reference when the source has no title yet", () => {
    render(<SourcesPanel sources={[source({ title: null })]} />);
    expect(screen.getByRole("listitem")).toHaveTextContent("@JMZunzu");
  });

  it("reports 0% for a source with no videos listed yet", () => {
    render(
      <SourcesPanel
        sources={[
          source({ videos_total: 0, videos_indexed: 0, videos_pending: 0, videos_failed: 0, videos_no_captions: 0 }),
        ]}
      />,
    );
    expect(screen.getByRole("progressbar")).toHaveAttribute("aria-valuenow", "0");
    expect(screen.getByRole("listitem")).toHaveTextContent("0 / 0 indexed");
  });

  it("says so when the workspace has no sources", () => {
    render(<SourcesPanel sources={[]} />);
    expect(screen.getByText("No sources in this workspace yet.")).toBeInTheDocument();
  });

  it("shows how many videos were skipped by the video limit", () => {
    render(<SourcesPanel sources={[source({ skipped_videos: 12 })]} />);
    expect(screen.getByText("12 videos skipped (video limit reached)")).toBeInTheDocument();
  });

  it("uses the singular for one skipped video and shows nothing for zero", () => {
    const { unmount } = render(<SourcesPanel sources={[source({ skipped_videos: 1 })]} />);
    expect(screen.getByText("1 video skipped (video limit reached)")).toBeInTheDocument();
    unmount();
    render(<SourcesPanel sources={[source({ skipped_videos: 0 })]} />);
    expect(screen.queryByText(/skipped/)).not.toBeInTheDocument();
  });

  describe("status label", () => {
    it("says Indexing while videos are pending", () => {
      render(<SourcesPanel sources={[source()]} />);
      expect(screen.getByText("Indexing")).toBeInTheDocument();
      expect(screen.queryByText("Up to date")).not.toBeInTheDocument();
    });

    it("says Up to date when nothing is pending and it has synced", () => {
      render(<SourcesPanel sources={[source({ videos_pending: 0 })]} />);
      expect(screen.getByText("Up to date")).toBeInTheDocument();
      expect(screen.queryByText("Indexing")).not.toBeInTheDocument();
    });

    it("shows neither label before the first check", () => {
      render(<SourcesPanel sources={[source({ last_synced_at: null, next_sync_at: null, videos_pending: 0 })]} />);
      expect(screen.queryByText("Up to date")).not.toBeInTheDocument();
      expect(screen.queryByText("Indexing")).not.toBeInTheDocument();
      expect(screen.getByText("Waiting for the first check")).toBeInTheDocument();
    });
  });

  describe("sync status", () => {
    const now = () => new Date("2026-12-13T17:00:00.000Z");

    it("shows when the source was checked and when the next check is due", () => {
      render(<SourcesPanel sources={[source()]} now={now} />);
      expect(screen.getByText("Checked 1 hour ago · next check in 23 hours")).toBeInTheDocument();
    });

    it("says it is waiting for the first check when never synced", () => {
      render(<SourcesPanel sources={[source({ last_synced_at: null, next_sync_at: null })]} now={now} />);
      expect(screen.getByText("Waiting for the first check")).toBeInTheDocument();
      expect(screen.queryByText(/Checked/)).not.toBeInTheDocument();
    });

    it("shows only the last check when no next check is scheduled", () => {
      render(<SourcesPanel sources={[source({ kind: "video", next_sync_at: null })]} now={now} />);
      expect(screen.getByText("Checked 1 hour ago")).toBeInTheDocument();
    });

    it("shows how many videos wait for next month's transcript budget", () => {
      render(<SourcesPanel sources={[source({ videos_waiting_budget: 5 })]} now={now} />);
      expect(screen.getByText("5 videos waiting for next month's transcript budget")).toBeInTheDocument();
    });

    it("uses the singular for one waiting video and shows nothing for zero", () => {
      const { unmount } = render(<SourcesPanel sources={[source({ videos_waiting_budget: 1 })]} now={now} />);
      expect(screen.getByText("1 video waiting for next month's transcript budget")).toBeInTheDocument();
      unmount();
      render(<SourcesPanel sources={[source({ videos_waiting_budget: 0 })]} now={now} />);
      expect(screen.queryByText(/waiting for next month/)).not.toBeInTheDocument();
    });
  });
});
