import { groupByVideo } from "../../lib/format";
import type { Citation } from "../../lib/types";
import { VideoEvidenceCard } from "./CitationCard";

/** Desktop column with the quotes behind the latest answer, grouped by video. */
export function EvidencePanel({ citations, active }: { citations: Citation[]; active: number | null }) {
  const groups = groupByVideo(citations);
  const quotes = citations.length;
  return (
    <aside aria-labelledby="evidence-title" className="flex min-h-0 flex-col border-l border-line bg-surface">
      <div className="border-b border-line px-5.5 pb-3 pt-5">
        <h2 id="evidence-title" className="font-serif text-[17px] font-semibold leading-snug">
          Evidence
        </h2>
        <p className="mt-1 text-[13px] text-muted">
          {quotes > 0
            ? `${quotes} ${quotes === 1 ? "quote" : "quotes"} from ${groups.length} ${groups.length === 1 ? "video" : "videos"}`
            : "Citations from the latest answer appear here."}
        </p>
      </div>
      {quotes > 0 && (
        <div className="grid content-start gap-2.5 overflow-y-auto p-3">
          {groups.map((g) => (
            <VideoEvidenceCard key={g.videoId} group={g} active={active} />
          ))}
        </div>
      )}
    </aside>
  );
}
