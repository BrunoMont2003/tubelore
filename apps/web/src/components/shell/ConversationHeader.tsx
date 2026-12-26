import { useEffect, useId, useState } from "react";
import type { SourceProgress } from "../../lib/types";
import { AddForm } from "../AddForm";
import type { SourceActions } from "../SourceMenu";
import { SourcesPanel } from "../SourcesPanel";

function plural(n: number, one: string, many: string): string {
  return `${n} ${n === 1 ? one : many}`;
}

/** Sources still being listed or ingested. */
function indexing(sources: SourceProgress[]): number {
  return sources.filter((s) => s.videos_pending > 0 || s.last_synced_at === null).length;
}

function chipLabel(sources: SourceProgress[] | null, error: string | null): string {
  if (!sources) return error ? "Sources · unavailable" : "Sources";
  if (sources.length === 0) return "Sources · none yet";
  const n = indexing(sources);
  return n > 0 ? `Sources · ${n} still indexing` : "Sources · up to date";
}

/** Desktop workspace header: title, counts and the sources chip with its panel. */
export function ConversationHeader({
  title,
  videosIndexed,
  sources,
  sourcesError,
  onAddSource,
  onRemoveSource,
  sourceActions,
  onBrowseLibrary,
}: {
  title: string;
  videosIndexed: number;
  sources: SourceProgress[] | null;
  sourcesError: string | null;
  onAddSource: (ref: string) => Promise<void>;
  onRemoveSource: (s: SourceProgress) => void;
  sourceActions?: SourceActions;
  onBrowseLibrary?: () => void;
}) {
  const [open, setOpen] = useState(false);
  const panelId = useId();
  useEffect(() => setOpen(false), [title]);
  useEffect(() => {
    if (!open) return;
    const onKey = (e: KeyboardEvent) => e.key === "Escape" && setOpen(false);
    document.addEventListener("keydown", onKey);
    return () => document.removeEventListener("keydown", onKey);
  }, [open]);

  const busy = sources ? indexing(sources) > 0 : false;
  return (
    <header className="relative flex items-center justify-between gap-4 border-b border-line px-10 py-4.5">
      <div className="min-w-0">
        <h1 className="truncate font-serif text-[22px] font-semibold leading-tight">{title}</h1>
        {sources && (
          <p className="mt-0.5 text-[13px] text-muted">
            {plural(videosIndexed, "video", "videos")} indexed from {plural(sources.length, "source", "sources")}
          </p>
        )}
      </div>
      <div className="flex flex-none items-center gap-2">
      {onBrowseLibrary && sources && (
        <button
          type="button"
          onClick={onBrowseLibrary}
          className="rounded-full border border-line-strong bg-surface px-3 py-1.5 text-[13px] font-medium text-ink hover:bg-paper-hover"
        >
          Browse library
        </button>
      )}
      {(sources || sourcesError) && (
        <button
          type="button"
          aria-expanded={open}
          aria-controls={panelId}
          onClick={() => setOpen((o) => !o)}
          className="inline-flex flex-none items-center gap-2 rounded-full border border-line bg-surface px-3 py-1.5 text-[13px] text-ink-2 hover:border-line-strong"
        >
          <span aria-hidden="true" className={`size-2 rounded-full ${busy ? "bg-busy" : "bg-ok"}`} />
          {chipLabel(sources, sourcesError)}
        </button>
      )}
      </div>
      {open && (
        <section
          id={panelId}
          aria-label="Sources"
          className="absolute right-10 top-full z-20 mt-2 grid max-h-[70vh] w-[440px] gap-3 overflow-y-auto rounded-xl border border-line-strong bg-surface p-4 shadow-composer"
        >
          {sourcesError ? (
            <p className="text-sm text-danger">{sourcesError}</p>
          ) : (
            <SourcesPanel sources={sources!} onRemove={onRemoveSource} actions={sourceActions} />
          )}
          {sources && sources.length > 0 && (
            <AddForm
              label="Channel, playlist or video"
              submitLabel="Add source"
              placeholder="Channel URL, @handle, playlist or video URL"
              onSubmit={onAddSource}
            />
          )}
        </section>
      )}
    </header>
  );
}
