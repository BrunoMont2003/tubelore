import { formatRelative } from "../lib/time";
import type { SourceProgress } from "../lib/types";
import { SourceMenu, type SourceActions } from "./SourceMenu";

/** Percent of a source's videos in a final state (indexed, or no captions to index). */
export function percentDone(s: SourceProgress): number {
  if (s.videos_total === 0) return 0;
  return Math.round(((s.videos_indexed + s.videos_no_captions) / s.videos_total) * 100);
}

export function details(s: SourceProgress): string[] {
  const out: string[] = [];
  if (s.videos_pending > 0) out.push(`${s.videos_pending} pending`);
  if (s.videos_failed > 0) out.push(`${s.videos_failed} failed`);
  if (s.videos_no_captions > 0) out.push(`${s.videos_no_captions} without captions`);
  return out;
}

/** Short state label shown next to the sync text; null before the first check (the sync text says so). */
export function statusLabel(s: SourceProgress): { text: string; done: boolean } | null {
  if (!s.last_synced_at) return null;
  return s.videos_pending > 0 ? { text: "Indexing", done: false } : { text: "Up to date", done: true };
}

export function syncStatus(s: SourceProgress, now: Date): string {
  if (!s.last_synced_at) return "Waiting for the first check";
  const checked = `Checked ${formatRelative(s.last_synced_at, now)}`;
  if (s.sync_enabled === false) return `${checked} · auto-sync paused`;
  return s.next_sync_at ? `${checked} · next check ${formatRelative(s.next_sync_at, now)}` : checked;
}

export function SourcesPanel({
  sources,
  onRemove,
  actions,
  now = () => new Date(),
}: {
  sources: SourceProgress[];
  onRemove?: (source: SourceProgress) => void;
  /** Pause/resume, sync now and move, in a menu per source. */
  actions?: SourceActions;
  /** Injectable clock for relative times. */
  now?: () => Date;
}) {
  if (sources.length === 0) return <p className="text-sm text-muted">No sources in this workspace yet.</p>;

  return (
    <ul className="divide-y divide-line">
      {sources.map((s) => {
        const name = s.title || s.youtube_ref;
        const pct = percentDone(s);
        const extra = details(s);
        const label = statusLabel(s);
        const done = label ? label.done : false;
        return (
          <li key={s.id} className="grid gap-1.5 py-3 text-sm text-ink">
            <div className="flex justify-between gap-4">
              <span className="truncate font-semibold">{name}</span>
              <span className="flex shrink-0 items-center gap-2 tabular-nums text-muted">
                {s.videos_indexed} / {s.videos_total} indexed
                {onRemove && (
                  <button
                    type="button"
                    aria-label={`Remove ${name}`}
                    onClick={() => onRemove(s)}
                    className="rounded-[8px] border border-danger bg-surface px-2 py-0.5 text-xs text-danger hover:bg-danger-soft"
                  >
                    Remove
                  </button>
                )}
                {actions && <SourceMenu source={s} actions={actions} />}
              </span>
            </div>
            <div
              role="progressbar"
              aria-label={`${name} progress`}
              aria-valuemin={0}
              aria-valuemax={100}
              aria-valuenow={pct}
              className="h-1.5 overflow-hidden rounded-full bg-line"
            >
              <div className={`h-full rounded-full ${done ? "bg-ok" : "bg-busy"}`} style={{ width: `${pct}%` }} />
            </div>
            <p className="text-xs text-muted">
              {label && (
                <span className={`mr-1.5 font-semibold ${label.done ? "text-ok" : "text-warn"}`}>
                  <span aria-hidden="true">● </span>
                  {label.text}
                </span>
              )}
              {label && <span aria-hidden="true">· </span>}
              <span>{syncStatus(s, now())}</span>
            </p>
            {(s.videos_waiting_budget ?? 0) > 0 && (
              <p className="text-xs text-warn">
                {s.videos_waiting_budget} {s.videos_waiting_budget === 1 ? "video" : "videos"} waiting for next month's
                transcript budget
              </p>
            )}
            {(s.skipped_videos ?? 0) > 0 && (
              <p className="text-xs text-warn">
                {s.skipped_videos} {s.skipped_videos === 1 ? "video" : "videos"} skipped (video limit reached)
              </p>
            )}
            {extra.length > 0 && <p className="text-xs text-muted">{extra.join(" · ")}</p>}
          </li>
        );
      })}
    </ul>
  );
}
