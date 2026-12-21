import type { Citation } from "../../lib/types";
import { CitationChipCard } from "./CitationCard";

export function CitationRow({ citations }: { citations: Citation[] }) {
  return (
    <ol aria-label="Evidence" className="flex gap-2 overflow-x-auto pb-1">
      {citations.map((c) => (
        <CitationChipCard key={c.n} citation={c} />
      ))}
    </ol>
  );
}
