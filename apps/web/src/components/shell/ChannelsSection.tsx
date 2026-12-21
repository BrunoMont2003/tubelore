import { useState } from "react";
import type { SourceProgress } from "../../lib/types";
import { AddForm } from "../AddForm";
import { ChannelAvatar, channelName } from "../library/ChannelAvatar";
import { percentDone, statusLabel } from "../SourcesPanel";

/** Rail list of the workspace's sources: where each stands, and the way into the Library. */
export function ChannelsSection({
  sources,
  activeId,
  onOpen,
  onAddSource,
}: {
  sources: SourceProgress[];
  /** Source whose library is open, if any. */
  activeId: string | null;
  /** Opens the library filtered to a source, or unfiltered for null. */
  onOpen: (sourceId: string | null) => void;
  onAddSource: (ref: string) => Promise<void>;
}) {
  const [adding, setAdding] = useState(false);
  return (
    <div>
      <div className="mx-2 mb-1.5 flex items-center justify-between">
        <h2 className="text-xs font-semibold uppercase leading-none tracking-wider text-muted">Channels</h2>
        <button type="button" onClick={() => onOpen(null)} className="rounded text-xs font-medium text-accent hover:underline">
          Library
        </button>
      </div>
      <ul className="grid gap-0.5">
        {sources.map((s, i) => {
          const label = statusLabel(s);
          const pct = percentDone(s);
          const active = s.id === activeId;
          return (
            <li key={s.id}>
              <button
                type="button"
                aria-current={active ? "true" : undefined}
                onClick={() => onOpen(s.id)}
                className={`flex w-full items-start gap-2.5 rounded-lg px-2.5 py-2 text-left ${
                  active ? "bg-surface ring-1 ring-line" : "hover:bg-paper-hover"
                }`}
              >
                <ChannelAvatar source={s} index={i} size="sm" />
                <span className="grid min-w-0 flex-1 gap-1">
                  <span className="flex items-baseline justify-between gap-2">
                    <span className={`truncate text-sm ${active ? "font-semibold text-ink" : "font-medium text-ink-2"}`}>{channelName(s)}</span>
                    <span className="font-mono text-xs tabular-nums text-muted">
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
