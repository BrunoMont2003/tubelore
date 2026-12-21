import type { Citation } from "../../lib/types";
import { CitationCard } from "./CitationCard";

/** Desktop column with the quotes behind the latest answer. */
export function EvidencePanel({ citations, active }: { citations: Citation[]; active: number | null }) {
  return (
    <aside aria-labelledby="evidence-title" className="flex min-h-0 flex-col border-l border-line bg-surface">
      <div className="border-b border-line px-5.5 pb-3 pt-5">
        <h2 id="evidence-title" className="font-serif text-[17px] font-semibold leading-snug">
          Evidence
        </h2>
        <p className="mt-1 text-[13px] text-muted">
          {citations.length > 0
            ? `${citations.length} ${citations.length === 1 ? "quote" : "quotes"} from your videos`
            : "Citations from the latest answer appear here."}
        </p>
      </div>
      {citations.length > 0 && (
        <ol className="grid gap-2.5 overflow-y-auto p-3.5">
          {citations.map((c) => (
            <CitationCard key={c.n} citation={c} active={active === c.n} />
          ))}
        </ol>
      )}
    </aside>
  );
}
