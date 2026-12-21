import { render, screen } from "@testing-library/react";
import { describe, expect, it } from "vitest";
import { AssistantMessage } from "../src/components/AssistantMessage";
import type { Citation } from "../src/lib/types";

const citation: Citation = {
  n: 1,
  video_youtube_id: "abc",
  title: "Great video",
  quote: "the exact words",
  start_s: 65,
  url: "https://www.youtube.com/watch?v=abc&t=65s",
};

describe("AssistantMessage", () => {
  it("renders [n] as a clickable superscript linking to the citation", () => {
    render(<AssistantMessage text="It works [1]." citations={[citation]} status="done" />);
    const ref = screen.getByRole("link", { name: "Reference 1" });
    expect(ref.closest("sup")).not.toBeNull();
    expect(ref).toHaveAttribute("href", citation.url);
    expect(ref).toHaveAttribute("target", "_blank");
    expect(ref).toHaveAttribute("rel", expect.stringContaining("noopener"));
  });

  it("lists citations with title, m:ss timestamp and quote", () => {
    render(<AssistantMessage text="It works [1]." citations={[citation]} status="done" />);
    const item = screen.getByRole("listitem");
    expect(item).toHaveTextContent("Great video");
    expect(item).toHaveTextContent("1:05");
    expect(item).toHaveTextContent("the exact words");
    expect(screen.getByRole("link", { name: /Great video/ })).toHaveAttribute("href", citation.url);
  });

  it("shows a loading indicator while streaming with no text yet", () => {
    render(<AssistantMessage text="" citations={[]} status="streaming" />);
    expect(screen.getByText("Thinking…")).toBeInTheDocument();
  });

  it("shows an inline error", () => {
    render(<AssistantMessage text="partial" citations={[]} status="error" error="Brain service unavailable" />);
    expect(screen.getByRole("alert")).toHaveTextContent("Brain service unavailable");
  });
});

describe("AssistantMessage steps", () => {
  const steps = [
    { tool: "search", input: "tariffs" },
    { tool: "list_videos", input: "" },
    { tool: "read_video", input: "abc" },
  ];

  it("lists a line per step while streaming with no text", () => {
    render(<AssistantMessage text="" citations={[]} status="streaming" steps={steps} />);
    expect(screen.getByText("Searching: tariffs")).toBeInTheDocument();
    expect(screen.getByText("Listing videos")).toBeInTheDocument();
    expect(screen.getByText("Reading a video")).toBeInTheDocument();
  });

  it("hides the lines once text arrives", () => {
    render(<AssistantMessage text="Hi" citations={[]} status="streaming" steps={steps} />);
    expect(screen.queryByText("Listing videos")).not.toBeInTheDocument();
  });

  it("renders as before without steps", () => {
    render(<AssistantMessage text="" citations={[]} status="streaming" />);
    expect(screen.getByText("Thinking…")).toBeInTheDocument();
  });
});

describe("AssistantMessage notice", () => {
  it("shows the notice as an amber note above the text", () => {
    render(<AssistantMessage text="Answer" citations={[]} status="done" notice="Shorter now" />);
    const note = screen.getByText("Shorter now");
    expect(note.className).toContain("amber");
    expect(note.compareDocumentPosition(screen.getByText("Answer")) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
  });

  it("shows the notice while waiting for the first token", () => {
    render(<AssistantMessage text="" citations={[]} status="streaming" notice="Shorter now" />);
    expect(screen.getByText("Shorter now")).toBeInTheDocument();
  });

  it("renders no note without a notice", () => {
    render(<AssistantMessage text="Answer" citations={[]} status="done" />);
    expect(document.querySelector('[class*="amber"]')).toBeNull();
  });
});
