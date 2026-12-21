import { formatTimestamp } from "../../lib/format";
import type { Citation } from "../../lib/types";

const LINK = { target: "_blank", rel: "noopener noreferrer" } as const;

/** Evidence-column card: number, title, serif quote and a link into the video. */
export function CitationCard({ citation: c, active }: { citation: Citation; active: boolean }) {
  return (
    <li
      data-active={active ? "true" : undefined}
      className={`rounded-[10px] border bg-paper p-3.5 transition-colors ${
        active ? "border-accent ring-[3px] ring-accent-soft" : "border-line"
      }`}
    >
      <div className="flex items-start gap-3">
        <span className="grid size-6 flex-none place-items-center rounded-md bg-accent-soft text-xs font-semibold leading-none text-accent">
          {c.n}
        </span>
        <h3 className="text-[14.5px] font-semibold leading-snug">{c.title}</h3>
      </div>
      <blockquote className="my-2.5 ml-9 font-serif text-[15px] italic leading-relaxed text-ink-2">“{c.quote}”</blockquote>
      <a
        href={c.url}
        {...LINK}
        className="ml-9 inline-flex items-center gap-2 rounded-lg border border-line bg-surface px-2.5 py-1.5 text-[13px] text-ink hover:border-line-strong"
      >
        <span aria-hidden="true">▶</span>
        <span>
          Watch from <b className="font-mono text-[12.5px] font-semibold text-accent">{formatTimestamp(c.start_s)}</b>
        </span>
      </a>
    </li>
  );
}

/** Compact card for the horizontal row under an answer on small screens. */
export function CitationChipCard({ citation: c }: { citation: Citation }) {
  return (
    <li className="w-[250px] flex-none rounded-[10px] border border-line bg-surface px-3 py-2.5 text-[13px]">
      <span className="font-mono text-xs font-semibold text-accent">
        {c.n} · {formatTimestamp(c.start_s)}
      </span>
      <a href={c.url} {...LINK} className="mt-0.5 block font-medium text-ink hover:underline">
        {c.title}
      </a>
      <blockquote className="mt-1 font-serif italic text-ink-2">“{c.quote}”</blockquote>
    </li>
  );
}
