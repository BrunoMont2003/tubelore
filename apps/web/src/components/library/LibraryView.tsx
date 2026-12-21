import { useEffect, useRef, useState } from "react";
import { fetchVideos } from "../../lib/api";
import type { LibraryVideo, SourceProgress, VideoPage, VideoState } from "../../lib/types";
import { AddForm } from "../AddForm";
import { details, percentDone, statusLabel, syncStatus } from "../SourcesPanel";
import { ChannelAvatar, channelName } from "./ChannelAvatar";
import { formatLength, formatPublished } from "./format";

/** The gateway's default page size; the "Load more" label mirrors it. */
const PAGE_SIZE = 50;
const SEARCH_DEBOUNCE_MS = 250;

const CHIPS: { id: VideoState | "all"; label: string }[] = [
  { id: "all", label: "All" },
  { id: "indexed", label: "Indexed" },
  { id: "pending", label: "Pending" },
  { id: "no_captions", label: "No captions" },
  { id: "failed", label: "Failed" },
];

const PILLS: Record<VideoState, { label: string; cls: string }> = {
  indexed: { label: "Indexed", cls: "bg-ok-soft text-ok" },
  pending: { label: "Pending", cls: "bg-warn-soft text-warn" },
  no_captions: { label: "No captions", cls: "bg-paper-2 text-muted" },
  failed: { label: "Failed", cls: "bg-danger-soft text-danger" },
};

function StatePill({ state }: { state: VideoState }) {
  const p = PILLS[state];
  return <span className={`inline-flex whitespace-nowrap rounded-full px-2.5 py-0.5 text-xs font-semibold ${p.cls}`}>{p.label}</span>;
}

function YouTubeLink({ video }: { video: LibraryVideo }) {
  return (
    <a href={video.url} target="_blank" rel="noopener noreferrer" className="whitespace-nowrap text-[13px] text-accent hover:underline">
      Open on YouTube ↗
    </a>
  );
}

const plural = (n: number, one: string, many: string) => `${n} ${n === 1 ? one : many}`;
const titleOf = (v: LibraryVideo) => v.title || v.youtube_id;

function ChannelCard({
  source,
  index,
  pressed,
  onSelect,
  onRemove,
}: {
  source: SourceProgress;
  index: number;
  pressed: boolean;
  onSelect: () => void;
  onRemove: (s: SourceProgress) => void;
}) {
  const name = channelName(source);
  const label = statusLabel(source);
  const extra = details(source);
  return (
    <div className={`grid content-start gap-2.5 rounded-xl border bg-surface p-3.5 ${pressed ? "border-ink" : "border-line"}`}>
      <button type="button" aria-pressed={pressed} onClick={onSelect} className="flex items-center gap-2.5 rounded-lg text-left">
        <ChannelAvatar source={source} index={index} />
        <span className="grid min-w-0">
          <b className="truncate text-sm">{name}</b>
          <small className="truncate text-xs text-muted">
            {source.youtube_ref} · {source.kind}
          </small>
        </span>
      </button>
      <div
        role="progressbar"
        aria-label={`${name} progress`}
        aria-valuemin={0}
        aria-valuemax={100}
        aria-valuenow={percentDone(source)}
        className="h-1.5 overflow-hidden rounded-full bg-line"
      >
        <div className={`h-full rounded-full ${label?.done ? "bg-ok" : "bg-busy"}`} style={{ width: `${percentDone(source)}%` }} />
      </div>
      <p className="flex flex-wrap items-center gap-x-3 gap-y-0.5 text-xs text-muted">
        {label && <span className={`font-semibold ${label.done ? "text-ok" : "text-warn"}`}>{label.text}</span>}
        <span className="tabular-nums">{source.videos_indexed} indexed</span>
        {extra.map((e) => (
          <span key={e}>{e}</span>
        ))}
      </p>
      <p className="flex items-center justify-between gap-2 text-xs text-muted">
        <span>{syncStatus(source, new Date())}</span>
        <button
          type="button"
          aria-label={`Remove ${name}`}
          onClick={() => onRemove(source)}
          className="rounded-[8px] border border-danger bg-surface px-2 py-0.5 text-xs text-danger hover:bg-danger-soft"
        >
          Remove
        </button>
      </p>
    </div>
  );
}

export interface LibraryViewProps {
  workspaceId: string;
  sources: SourceProgress[] | null;
  sourcesError: string | null;
  /** Source the list is filtered to; null for every channel. */
  sourceId: string | null;
  onSourceChange: (id: string | null) => void;
  desktop: boolean;
  onAsk: () => void;
  onAddSource: (ref: string) => Promise<void>;
  onRemoveSource: (s: SourceProgress) => void;
  /** Handles an expired session; true when the error was one. */
  expired: (e: unknown) => boolean;
}

/** Library: channel cards, title search, state chips and the paged videos list of a workspace. */
export function LibraryView({
  workspaceId,
  sources,
  sourcesError,
  sourceId,
  onSourceChange,
  desktop,
  onAsk,
  onAddSource,
  onRemoveSource,
  expired,
}: LibraryViewProps) {
  const [state, setState] = useState<VideoState | undefined>();
  const [search, setSearch] = useState("");
  const [q, setQ] = useState("");
  const [page, setPage] = useState<VideoPage | null>(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [more, setMore] = useState<{ busy: boolean; error: string | null }>({ busy: false, error: null });
  const [attempt, setAttempt] = useState(0);
  const moreCtl = useRef<AbortController | null>(null);

  useEffect(() => {
    const t = setTimeout(() => setQ(search.trim()), SEARCH_DEBOUNCE_MS);
    return () => clearTimeout(t);
  }, [search]);

  // Adding or removing a source changes what the library holds; progress polling does not.
  const sourceKey = sources?.map((s) => s.id).join(",") ?? "";

  useEffect(() => {
    const ctl = new AbortController();
    setLoading(true);
    setError(null);
    setMore({ busy: false, error: null });
    fetchVideos(workspaceId, { source: sourceId ?? undefined, state, q: q || undefined }, ctl.signal)
      .then((p) => {
        setPage(p);
        setLoading(false);
      })
      .catch((e: Error) => {
        if (ctl.signal.aborted || expired(e)) return;
        setError(e.message);
        setLoading(false);
      });
    return () => {
      ctl.abort();
      moreCtl.current?.abort();
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [workspaceId, sourceId, state, q, sourceKey, attempt]);

  async function loadMore() {
    if (!page || more.busy) return;
    const ctl = new AbortController();
    moreCtl.current = ctl;
    setMore({ busy: true, error: null });
    try {
      const next = await fetchVideos(workspaceId, { source: sourceId ?? undefined, state, q: q || undefined, offset: page.videos.length }, ctl.signal);
      if (ctl.signal.aborted) return;
      setPage((cur) => (cur ? { ...next, videos: [...cur.videos, ...next.videos] } : next));
      setMore({ busy: false, error: null });
    } catch (e) {
      if (ctl.signal.aborted || expired(e)) return;
      setMore({ busy: false, error: (e as Error).message });
    }
  }

  function clearFilters() {
    setSearch("");
    setQ("");
    setState(undefined);
  }

  const list = sources ?? [];
  const selected = list.find((s) => s.id === sourceId);
  const indexed = list.reduce((n, s) => n + s.videos_indexed, 0);
  const total = list.reduce((n, s) => n + s.videos_total, 0);
  const scope = selected ? channelName(selected) : "all channels";
  const filtered = state !== undefined || q !== "";
  const videos = page?.videos ?? [];

  const filters = (
    <div className="flex flex-wrap items-center gap-3">
      <label className="flex min-w-0 flex-1 items-center gap-2 rounded-[10px] border border-line-strong bg-surface px-3 py-2 lg:max-w-sm">
        <span aria-hidden="true" className="text-muted">
          ⌕
        </span>
        <input
          type="search"
          aria-label="Search titles"
          value={search}
          onChange={(e) => setSearch(e.target.value)}
          placeholder={selected ? `Search titles in ${channelName(selected)}…` : "Search titles…"}
          className="min-w-0 flex-1 bg-transparent text-sm text-ink placeholder:text-muted focus:outline-none"
        />
      </label>
      <div role="group" aria-label="Status" className="flex flex-wrap gap-1.5">
        {CHIPS.map((c) => {
          const pressed = (c.id === "all" ? undefined : c.id) === state;
          return (
            <button
              key={c.id}
              type="button"
              aria-pressed={pressed}
              onClick={() => setState(c.id === "all" ? undefined : c.id)}
              className={`rounded-full border px-3 py-1.5 text-[13px] ${
                pressed ? "border-ink bg-ink font-semibold text-paper" : "border-line bg-surface text-ink-2 hover:border-line-strong"
              }`}
            >
              {c.label}
              {page && <small className="ml-1.5 tabular-nums opacity-75">{page.counts[c.id]}</small>}
            </button>
          );
        })}
      </div>
    </div>
  );

  let body;
  if (error) {
    body = (
      <div role="alert" className="grid justify-items-start gap-2 rounded-xl bg-danger-soft p-4 text-sm text-danger">
        <p>{error}</p>
        <button type="button" onClick={() => setAttempt((n) => n + 1)} className="rounded-[8px] border border-danger bg-surface px-3 py-1 text-xs">
          Try again
        </button>
      </div>
    );
  } else if (!page) {
    body = <p className="text-sm text-muted">Loading videos…</p>;
  } else if (videos.length === 0) {
    body = (
      <div className="grid justify-items-start gap-2 rounded-xl border border-dashed border-line-dashed p-5 text-sm text-ink-2">
        <p>{filtered ? `No videos match ${q ? `"${q}"` : "this filter"}.` : "No videos in this library yet."}</p>
        {filtered && (
          <button type="button" onClick={clearFilters} className="rounded-[8px] border border-line-strong bg-surface px-3 py-1 text-xs hover:bg-paper-hover">
            Clear filters
          </button>
        )}
      </div>
    );
  } else if (desktop) {
    body = (
      <table className="w-full border-collapse text-left text-sm">
        <caption className="sr-only">{scope} · newest first</caption>
        <thead className="text-xs uppercase tracking-wider text-muted">
          <tr>
            <th scope="col" className="py-2 pr-3 font-semibold">Video</th>
            <th scope="col" className="px-3 py-2 font-semibold">Published</th>
            <th scope="col" className="px-3 py-2 font-semibold">Length</th>
            <th scope="col" className="px-3 py-2 font-semibold">Status</th>
            <th scope="col" className="py-2 pl-3"><span className="sr-only">Open</span></th>
          </tr>
        </thead>
        <tbody className="divide-y divide-line">
          {videos.map((v) => (
            <tr key={v.id}>
              <td className="py-2.5 pr-3 font-semibold">{titleOf(v)}</td>
              <td className="whitespace-nowrap px-3 py-2.5 tabular-nums text-ink-2">{formatPublished(v.published_at)}</td>
              <td className="whitespace-nowrap px-3 py-2.5 font-mono text-[13px] tabular-nums text-ink-2">{formatLength(v.duration_s)}</td>
              <td className="px-3 py-2.5"><StatePill state={v.state} /></td>
              <td className="py-2.5 pl-3 text-right"><YouTubeLink video={v} /></td>
            </tr>
          ))}
        </tbody>
      </table>
    );
  } else {
    body = (
      <ul aria-label="Videos" className="divide-y divide-line">
        {videos.map((v) => (
          <li key={v.id} className="grid grid-cols-[minmax(0,1fr)_auto] items-center gap-x-3 gap-y-0.5 py-3">
            <b className="text-sm">{titleOf(v)}</b>
            <StatePill state={v.state} />
            <small className="text-xs tabular-nums text-muted">
              {formatPublished(v.published_at)} · {formatLength(v.duration_s)}
            </small>
            <YouTubeLink video={v} />
          </li>
        ))}
      </ul>
    );
  }

  const pager = page && videos.length > 0 && !error && (
    <div className="flex flex-wrap items-center justify-between gap-3 text-[13px] text-muted">
      <span>{`Showing 1–${videos.length} of ${page.total}`}</span>
      {more.error && <span role="alert" className="text-danger">{more.error}</span>}
      {videos.length < page.total && (
        <button
          type="button"
          disabled={more.busy}
          onClick={loadMore}
          className="rounded-[10px] border border-line-strong bg-surface px-4 py-2 text-sm font-medium text-ink hover:bg-paper-hover disabled:opacity-60"
        >
          {more.busy ? "Loading…" : `Load ${PAGE_SIZE} more`}
        </button>
      )}
    </div>
  );

  return (
    <section aria-label="Library" className="flex min-h-0 min-w-0 flex-1 flex-col">
      {desktop && (
        <header className="flex items-center justify-between gap-4 border-b border-line px-10 py-4.5">
          <div className="min-w-0">
            <h1 className="font-serif text-[22px] font-semibold leading-tight">Library</h1>
            {sources && (
              <p className="mt-0.5 text-[13px] text-muted">
                {indexed} of {total} videos ready to answer from · {plural(list.length, "channel", "channels")}
              </p>
            )}
          </div>
          <button
            type="button"
            onClick={onAsk}
            className="rounded-[10px] border border-line-strong bg-surface px-4 py-2 text-sm font-medium hover:bg-paper-hover"
          >
            Ask about these videos
          </button>
        </header>
      )}
      <div className="min-h-0 flex-1 overflow-y-auto px-4 py-4 lg:px-10 lg:py-6" aria-busy={loading}>
        <div className="mx-auto grid max-w-[1040px] gap-5">
          {sourcesError && (
            <p role="alert" className="rounded-lg bg-danger-soft p-3 text-sm text-danger">
              {sourcesError}
            </p>
          )}
          {desktop ? (
            <div role="group" aria-label="Channels" className="grid gap-3 [grid-template-columns:repeat(auto-fill,minmax(260px,1fr))]">
              {list.map((s, i) => (
                <ChannelCard
                  key={s.id}
                  source={s}
                  index={i}
                  pressed={s.id === sourceId}
                  onSelect={() => onSourceChange(s.id === sourceId ? null : s.id)}
                  onRemove={onRemoveSource}
                />
              ))}
              <div className="grid content-start gap-2 rounded-xl border border-dashed border-line-dashed p-3.5">
                <b className="text-sm">Add a channel, playlist or video</b>
                <AddForm label="Channel, playlist or video" submitLabel="Add" placeholder="@handle or YouTube URL" onSubmit={onAddSource} />
              </div>
            </div>
          ) : (
            <div role="group" aria-label="Channels" className="flex gap-1.5 overflow-x-auto pb-1">
              {list.map((s) => (
                <button
                  key={s.id}
                  type="button"
                  aria-pressed={s.id === sourceId}
                  onClick={() => onSourceChange(s.id === sourceId ? null : s.id)}
                  className={`flex-none whitespace-nowrap rounded-full border px-3 py-1.5 text-[13px] ${
                    s.id === sourceId ? "border-ink bg-ink font-semibold text-paper" : "border-line bg-surface text-ink-2"
                  }`}
                >
                  {channelName(s)} <small className="ml-1 tabular-nums opacity-75">{s.videos_indexed}/{s.videos_total}</small>
                </button>
              ))}
            </div>
          )}
          {filters}
          {body}
          {pager}
        </div>
      </div>
    </section>
  );
}
