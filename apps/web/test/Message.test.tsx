import { fireEvent, render, screen } from "@testing-library/react";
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

  it("lists citations with title and m:ss timestamp chip", () => {
    render(<AssistantMessage text="It works [1]." citations={[citation]} status="done" />);
    const item = screen.getByRole("listitem");
    expect(item).toHaveTextContent("Great video");
    expect(item).toHaveTextContent("1:05");
    expect(screen.getByRole("link", { name: /1 · 1:05/ })).toHaveAttribute("title", "“the exact words”");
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
  it("shows the notice as a warning note above the text", () => {
    render(<AssistantMessage text="Answer" citations={[]} status="done" notice="Shorter now" />);
    const note = screen.getByText("Shorter now");
    expect(note.className).toContain("warn");
    expect(note.compareDocumentPosition(screen.getByText("Answer")) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
  });

  it("shows the notice while waiting for the first token", () => {
    render(<AssistantMessage text="" citations={[]} status="streaming" notice="Shorter now" />);
    expect(screen.getByText("Shorter now")).toBeInTheDocument();
  });

  it("renders no note without a notice", () => {
    render(<AssistantMessage text="Answer" citations={[]} status="done" />);
    expect(document.querySelector('[class*="warn"]')).toBeNull();
  });
});

describe("AssistantMessage markdown", () => {
  const c2: Citation = { ...citation, n: 2, url: "https://y.test/2" };
  const cites = [citation, c2];

  it("renders bullets, bold and italic as elements, not literal markers", () => {
    const { container } = render(
      <AssistantMessage text={"Intro\n\n* **Point:** detail\n- *soft*\n+ `code`"} citations={[]} status="done" inlineCitations={false} />,
    );
    const items = container.querySelectorAll("ul > li");
    expect(items).toHaveLength(3);
    expect(items[0]!.querySelector("strong")).toHaveTextContent("Point:");
    expect(items[1]!.querySelector("em")).toHaveTextContent("soft");
    expect(items[2]!.querySelector("code")).toHaveTextContent("code");
    expect(container.textContent).not.toContain("**");
  });

  it("renders numbered lists and headings as bold paragraphs", () => {
    const { container } = render(<AssistantMessage text={"## Title\n\n1. a\n2. b"} citations={[]} status="done" />);
    expect(container.querySelectorAll("ol > li")).toHaveLength(2);
    expect(screen.getByText("Title").closest("p")!.className).toContain("font-bold");
  });

  it("keeps markers working inside bold and list items with hover callbacks", () => {
    const calls: Array<number | null> = [];
    render(
      <AssistantMessage
        text={"* **Claim [1]**\n* Other [2]"}
        citations={cites}
        status="done"
        inlineCitations={false}
        onCitationActive={(n) => calls.push(n)}
      />,
    );
    const m1 = screen.getByRole("link", { name: "Reference 1" });
    expect(m1.closest("strong")).not.toBeNull();
    expect(screen.getByRole("link", { name: "Reference 2" }).closest("li")).not.toBeNull();
    fireEvent.mouseEnter(m1);
    fireEvent.mouseLeave(m1);
    fireEvent.focus(m1);
    expect(calls).toEqual([1, null, 1]);
  });

  it("shows an unclosed ** as text while streaming", () => {
    const { container } = render(<AssistantMessage text="so **bold start" citations={[]} status="streaming" />);
    expect(container.querySelector("strong")).toBeNull();
    expect(container).toHaveTextContent("so **bold start");
  });

  it("never injects HTML from the answer", () => {
    const { container } = render(<AssistantMessage text={"<img src=x onerror=alert(1)> **b**"} citations={[]} status="done" />);
    expect(container.querySelector("img")).toBeNull();
    expect(container).toHaveTextContent("<img src=x onerror=alert(1)>");
  });
});

describe("CitationRow grouping", () => {
  it("shows one card per video with a chip per quote", () => {
    const cs: Citation[] = [
      { ...citation, n: 1, channel: "Zed" },
      { ...citation, n: 2, start_s: 130, channel: "Zed" },
      { ...citation, n: 3, video_youtube_id: "other", title: "Other", url: "https://y.test/o" },
    ];
    render(<AssistantMessage text="x" citations={cs} status="done" />);
    const cards = screen.getAllByRole("listitem");
    expect(cards).toHaveLength(2);
    expect(cards[0]).toHaveTextContent("Zed · 2 quotes");
    expect(cards[0]).toHaveTextContent("1 · 1:05");
    expect(cards[0]).toHaveTextContent("2 · 2:10");
    expect(cards[1]).toHaveTextContent("1 quote");
  });
});
