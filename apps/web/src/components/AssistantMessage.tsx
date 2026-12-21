import type { ReactNode } from "react";
import { splitReferences } from "../lib/format";
import { parseMarkdown, type Block, type Inline } from "../lib/markdown";
import type { AnswerStatus, AnswerStep, Citation } from "../lib/types";
import { CitationRow } from "./chat/CitationRow";

interface Props {
  text: string;
  citations: Citation[];
  status: AnswerStatus;
  error?: string;
  steps?: AnswerStep[];
  /** Server note about this answer (e.g. a reduced Deep answer), shown above the text. */
  notice?: string;
  /** Citation whose marker or card is hovered/focused. */
  activeCitation?: number | null;
  /** Called when a marker gains or loses hover/focus. */
  onCitationActive?: (n: number | null) => void;
  /** Lists the citations as a row under the answer; off where an Evidence column shows them. */
  inlineCitations?: boolean;
}

/** One progress line per Deep-mode tool call, while the answer is still being researched. */
function stepLabel({ tool, input }: AnswerStep): string {
  if (tool === "search") return `Searching: ${input}`;
  if (tool === "list_videos") return "Listing videos";
  if (tool === "read_video") return "Reading a video";
  return tool;
}

/** Past-tense line of the research trace kept with the finished answer. */
function traceItem({ tool, input }: AnswerStep) {
  if (tool === "search") {
    return (
      <>
        Searched <code className="rounded bg-paper-2 px-1.5 py-px font-mono text-[12.5px] text-ink-2">{input}</code>
      </>
    );
  }
  if (tool === "list_videos") return "Listed videos";
  if (tool === "read_video") return "Read a video";
  return tool;
}

const MARKER =
  "mx-px inline-grid h-5 min-w-[22px] place-items-center rounded-md border px-1.5 align-[2px] font-sans text-xs font-semibold leading-none no-underline";

type RenderText = (text: string, key: string) => ReactNode;

function renderInline(nodes: Inline[], key: string, renderText: RenderText): ReactNode {
  return nodes.map((n, i) => {
    const k = `${key}.${i}`;
    if (n.kind === "text") return renderText(n.text, k);
    if (n.kind === "bold") return <strong key={k}>{renderInline(n.children, k, renderText)}</strong>;
    if (n.kind === "italic") return <em key={k}>{renderInline(n.children, k, renderText)}</em>;
    return (
      <code key={k} className="rounded bg-paper-2 px-1.5 py-px font-mono text-[0.8em] text-ink-2">
        {renderText(n.text, k)}
      </code>
    );
  });
}

function renderBlock(b: Block, i: number, renderText: RenderText): ReactNode {
  const key = `b${i}`;
  if (b.kind === "paragraph") {
    return (
      <p key={key} className="whitespace-pre-line">
        {renderInline(b.children, key, renderText)}
      </p>
    );
  }
  if (b.kind === "heading") {
    return (
      <p key={key} className="whitespace-pre-line font-bold">
        {renderInline(b.children, key, renderText)}
      </p>
    );
  }
  const items = b.items.map((item, j) => <li key={j}>{renderInline(item, `${key}.${j}`, renderText)}</li>);
  const cls = "grid gap-1.5 pl-6 marker:font-semibold marker:text-accent";
  return b.ordered ? (
    <ol key={key} start={b.start} className={`list-decimal ${cls}`}>
      {items}
    </ol>
  ) : (
    <ul key={key} className={`list-disc ${cls}`}>
      {items}
    </ul>
  );
}

export function AssistantMessage({
  text,
  citations,
  status,
  error,
  steps = [],
  notice,
  activeCitation = null,
  onCitationActive,
  inlineCitations = true,
}: Props) {
  const byN = new Map(citations.map((c) => [c.n, c]));
  const known = new Set(byN.keys());
  const renderText = (t: string, key: string): ReactNode =>
    splitReferences(t, known).map((p, i) =>
      p.kind === "text" ? (
        <span key={`${key}.${i}`}>{p.text}</span>
      ) : (
        <sup key={`${key}.${i}`} className="static text-xs">
          <a
            href={byN.get(p.n)!.url}
            target="_blank"
            rel="noopener noreferrer"
            aria-label={`Reference ${p.n}`}
            onMouseEnter={() => onCitationActive?.(p.n)}
            onMouseLeave={() => onCitationActive?.(null)}
            onFocus={() => onCitationActive?.(p.n)}
            onBlur={() => onCitationActive?.(null)}
            className={`${MARKER} ${
              activeCitation === p.n
                ? "border-accent bg-accent text-accent-ink"
                : "border-accent-line bg-accent-soft text-accent hover:border-accent hover:bg-accent hover:text-accent-ink"
            }`}
          >
            {p.n}
          </a>
        </sup>
      ),
    );
  const waiting = status === "streaming" && text === "";
  const searches = steps.filter((s) => s.tool === "search").length;

  return (
    <article aria-label="Answer" className="grid max-w-[680px] gap-3.5">
      {steps.length > 0 && (
        <div className="flex items-center gap-2.5 text-[13px] text-muted">
          <span className="inline-flex items-center rounded-full bg-accent-soft px-2.5 py-0.5 text-xs font-semibold text-accent">
            Deep answer
          </span>
          {searches > 0 && `${searches} ${searches === 1 ? "search" : "searches"}`}
        </div>
      )}
      {notice && <p className="rounded-md bg-warn-soft px-2.5 py-1 text-xs text-warn">{notice}</p>}
      {waiting ? (
        <>
          <p className="text-muted">Thinking…</p>
          {steps.length > 0 && (
            <ul className="space-y-0.5 text-sm text-muted">
              {steps.map((s, i) => (
                <li key={i}>{stepLabel(s)}</li>
              ))}
            </ul>
          )}
        </>
      ) : (
        <>
          {steps.length > 0 && (
            <details className="border-l-2 border-line pl-3.5">
              <summary className="cursor-pointer text-[13px] text-ink-2">How this answer was researched</summary>
              <ol className="mt-2 grid gap-1 text-[13px] text-muted">
                {steps.map((s, i) => (
                  <li key={i}>
                    <span aria-hidden="true" className="mr-2 font-bold text-ok">
                      ✓
                    </span>
                    {traceItem(s)}
                  </li>
                ))}
              </ol>
            </details>
          )}
          <div className="grid gap-3.5 font-serif text-[16.5px] leading-[1.7] text-ink lg:text-[17.5px]">
            {parseMarkdown(text).map((b, i) => renderBlock(b, i, renderText))}
          </div>
        </>
      )}
      {status === "error" && (
        <p role="alert" className="rounded-md bg-danger-soft px-2.5 py-1 text-sm text-danger">
          {error ?? "Something went wrong"}
        </p>
      )}
      {inlineCitations && citations.length > 0 && <CitationRow citations={citations} />}
    </article>
  );
}
