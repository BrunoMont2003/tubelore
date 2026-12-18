import { formatRelative } from "../lib/time";
import type { SourceProgress } from "../lib/types";

/** Percent of a source's videos in a final state (indexed, or no captions to index). */
function percentDone(s: SourceProgress): number {
  if (s.videos_total === 0) return 0;
  return Math.round(((s.videos_indexed + s.videos_no_captions) / s.videos_total) * 100);
}

function details(s: SourceProgress): string[] {
  const out: string[] = [];
  if (s.videos_pending > 0) out.push(`${s.videos_pending} pending`);
  if (s.videos_failed > 0) out.push(`${s.videos_failed} failed`);
  if (s.videos_no_captions > 0) out.push(`${s.videos_no_captions} without captions`);
  return out;
}

function syncStatus(s: SourceProgress, now: Date): string {
  if (!s.last_synced_at) return "Waiting for the first check";
  const checked = `Checked ${formatRelative(s.last_synced_at, now)}`;
  return s.next_sync_at ? `${checked} · next check ${formatRelative(s.next_sync_at, now)}` : checked;
}

export function SourcesPanel({
  sources,
  onRemove,
  now = () => new Date(),
}: {
  sources: SourceProgress[];
  onRemove?: (source: SourceProgress) => void;
  /** Injectable clock for relative times. */
  now?: () => Date;
}) {
  if (sources.length === 0) return <p className="text-sm text-slate-500">No sources in this workspace yet.</p>;

  return (
    <ul className="space-y-2">
      {sources.map((s) => {
        const name = s.title || s.youtube_ref;
        const pct = percentDone(s);
        const extra = details(s);
        return (
          <li key={s.id} className="text-sm">
            <div className="flex justify-between gap-4">
              <span className="truncate font-medium">{name}</span>
              <span className="flex shrink-0 items-center gap-2 text-slate-600">
                {s.videos_indexed} / {s.videos_total} indexed
                {onRemove && (
                  <button
                    type="button"
                    aria-label={`Remove ${name}`}
                    onClick={() => onRemove(s)}
                    className="rounded border border-slate-300 px-1.5 text-xs text-red-700 hover:bg-red-50"
                  >
                    Remove
                  </button>
                )}
              </span>
            </div>
            <div
              role="progressbar"
              aria-label={`${name} progress`}
              aria-valuemin={0}
              aria-valuemax={100}
              aria-valuenow={pct}
              className="mt-1 h-1.5 overflow-hidden rounded bg-slate-200"
            >
              <div className="h-full bg-indigo-600" style={{ width: `${pct}%` }} />
            </div>
            <p className="mt-0.5 text-xs text-slate-500">{syncStatus(s, now())}</p>
            {(s.videos_waiting_budget ?? 0) > 0 && (
              <p className="mt-0.5 text-xs text-amber-700">
                {s.videos_waiting_budget} {s.videos_waiting_budget === 1 ? "video" : "videos"} waiting for next month's
                transcript budget
              </p>
            )}
            {(s.skipped_videos ?? 0) > 0 && (
              <p className="mt-0.5 text-xs text-amber-700">
                {s.skipped_videos} {s.skipped_videos === 1 ? "video" : "videos"} skipped (video limit reached)
              </p>
            )}
            {extra.length > 0 && <p className="mt-0.5 text-xs text-slate-500">{extra.join(" · ")}</p>}
          </li>
        );
      })}
    </ul>
  );
}
