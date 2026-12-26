import { useState } from "react";
import type { SourceProgress } from "../../lib/types";
import { AddForm } from "../AddForm";
import { SourceMenu, type SourceActions } from "../SourceMenu";
import { ChannelAvatar, channelName } from "../library/ChannelAvatar";
import { percentDone, statusLabel } from "../SourcesPanel";

/** Rail list of the workspace's sources: where each stands, and the way into the Library. */
export function ChannelsSection({
  sources,
  activeId,
  onOpen,
  onAddSource,
  actions,
}: {
  sources: SourceProgress[];
  /** Source whose library is open, if any. */
  activeId: string | null;
  /** Opens the library filtered to a source, or unfiltered for null. */
  onOpen: (sourceId: string | null) => void;
  onAddSource: (ref: string) => Promise<void>;
  /** Pause/resume, sync now and move, in a menu per channel. */
  actions?: SourceActions;
}) {
  const [adding, setAdding] = useState(false);
  return (
    <div>
      <h2 className="mx-2 mb-1.5 text-xs font-semibold uppercase leading-none tracking-wider text-muted">Channels</h2>
      <ul className="grid gap-0.5">
        {sources.map((s, i) => {
          const label = statusLabel(s);
          const pct = percentDone(s);
          const active = s.id === activeId;
          return (
            <li key={s.id} className="flex items-start gap-0.5">
              <button
                type="button"
                aria-current={active ? "true" : undefined}
                onClick={() => onOpen(s.id)}
                className={`flex min-w-0 flex-1 items-start gap-2.5 rounded-lg px-2.5 py-2 text-left ${
                  active ? "bg-surface ring-1 ring-line" : "hover:bg-paper-hover"
                }`}
              >
                <ChannelAvatar source={s} index={i} size="sm" />
                <span className="grid min-w-0 flex-1 gap-1">
                  <span className="flex min-w-0 items-baseline justify-between gap-2">
                    <span title={channelName(s)} className={`min-w-0 truncate text-sm ${active ? "font-semibold text-ink" : "font-medium text-ink-2"}`}>{channelName(s)}</span>
                    <span className="shrink-0 font-mono text-xs tabular-nums text-muted">
                      {s.videos_indexed}/{s.videos_total}
                    </span>
                  </span>
                  <span
                    role="progressbar"
                    aria-label={`${channelName(s)} progress`}
                    aria-valuemin={0}
                    aria-valuemax={100}
                    aria-valuenow={pct}
                    className="block h-1 overflow-hidden rounded-full bg-line"
                  >
                    <span className={`block h-full rounded-full ${label?.done ? "bg-ok" : "bg-busy"}`} style={{ width: `${pct}%` }} />
                  </span>
                  <span className={`text-xs ${label?.done ? "text-ok" : "text-warn"}`}>{label?.text ?? "Waiting"}</span>
                </span>
              </button>
              {actions && <SourceMenu source={s} actions={actions} />}
            </li>
          );
        })}
      </ul>
      <button
        type="button"
        aria-expanded={adding}
        onClick={() => setAdding((a) => !a)}
        className="mt-1 w-full rounded-lg border border-dashed border-line-dashed px-2.5 py-2 text-left text-sm text-ink-2 hover:bg-paper-hover"
      >
        Add channel, playlist or video
      </button>
      {adding && (
        <div className="mt-2">
          <AddForm label="New channel, playlist or video" submitLabel="Add source" placeholder="@handle or URL" onSubmit={onAddSource} />
        </div>
      )}
    </div>
  );
}
