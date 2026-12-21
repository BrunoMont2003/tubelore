import { formatTimestamp, splitReferences } from "../lib/format";
import type { AnswerStatus, AnswerStep, Citation } from "../lib/types";

interface Props {
  text: string;
  citations: Citation[];
  status: AnswerStatus;
  error?: string;
  steps?: AnswerStep[];
  /** Server note about this answer (e.g. a reduced Deep answer), shown above the text. */
  notice?: string;
}

/** One progress line per Deep-mode tool call. */
function stepLabel({ tool, input }: AnswerStep): string {
  if (tool === "search") return `Searching: ${input}`;
  if (tool === "list_videos") return "Listing videos";
  if (tool === "read_video") return "Reading a video";
  return tool;
}

export function AssistantMessage({ text, citations, status, error, steps = [], notice }: Props) {
  const byN = new Map(citations.map((c) => [c.n, c]));
  const parts = splitReferences(text, new Set(byN.keys()));
  const waiting = status === "streaming" && text === "";

  return (
    <div className="max-w-prose rounded-lg bg-white px-4 py-3 shadow-sm ring-1 ring-slate-200">
      {notice && <p className="mb-2 rounded bg-amber-50 px-2 py-1 text-xs text-amber-800">{notice}</p>}
      {waiting ? (
        <>
          <p className="text-slate-500">Thinking…</p>
          {steps.length > 0 && (
            <ul className="mt-1 space-y-0.5 text-sm text-slate-500">
              {steps.map((s, i) => (
                <li key={i}>{stepLabel(s)}</li>
              ))}
            </ul>
          )}
        </>
      ) : (
        <p className="whitespace-pre-wrap leading-relaxed">
          {parts.map((p, i) =>
            p.kind === "text" ? (
              <span key={i}>{p.text}</span>
            ) : (
              <sup key={i}>
                <a
                  href={byN.get(p.n)!.url}
                  target="_blank"
                  rel="noopener noreferrer"
                  aria-label={`Reference ${p.n}`}
                  className="px-0.5 font-medium text-indigo-600 hover:underline"
                >
                  {p.n}
                </a>
              </sup>
            ),
          )}
        </p>
      )}
      {status === "error" && (
        <p role="alert" className="mt-2 rounded bg-red-50 px-2 py-1 text-sm text-red-700">
          {error ?? "Something went wrong"}
        </p>
      )}
      {citations.length > 0 && (
        <ol className="mt-3 space-y-2 border-t border-slate-100 pt-3 text-sm">
          {citations.map((c) => (
            <li key={c.n}>
              <span className="mr-1 text-slate-400">[{c.n}]</span>
              <a
                href={c.url}
                target="_blank"
                rel="noopener noreferrer"
                className="font-medium text-indigo-600 hover:underline"
              >
                {c.title}
              </a>
              <span className="ml-2 rounded bg-slate-100 px-1.5 py-0.5 font-mono text-xs text-slate-600">
                {formatTimestamp(c.start_s)}
              </span>
              <blockquote className="mt-1 border-l-2 border-slate-200 pl-2 text-slate-600">“{c.quote}”</blockquote>
            </li>
          ))}
        </ol>
      )}
    </div>
  );
}
