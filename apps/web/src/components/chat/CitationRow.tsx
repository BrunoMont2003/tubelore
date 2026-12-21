import { groupByVideo } from "../../lib/format";
import type { Citation } from "../../lib/types";
import { VideoChipCard } from "./CitationCard";

export function CitationRow({ citations }: { citations: Citation[] }) {
  return (
    <ol aria-label="Evidence" className="flex gap-2 overflow-x-auto pb-1">
      {groupByVideo(citations).map((g) => (
        <VideoChipCard key={g.videoId} group={g} />
      ))}
    </ol>
  );
}
