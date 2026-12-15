import { useEffect, useRef, useState, type FormEvent } from "react";
import { AssistantMessage } from "./components/AssistantMessage";
import { SourcesPanel } from "./components/SourcesPanel";
import { fetchSources, fetchWorkspaces, streamAnswer } from "./lib/api";
import type { ChatTurn, SourceProgress, Workspace } from "./lib/types";

type Assistant = Extract<ChatTurn, { role: "assistant" }>;

/** How often source progress refreshes while some videos are still being ingested. */
const SOURCES_POLL_MS = 30_000;

export function App() {
  const [workspaces, setWorkspaces] = useState<Workspace[] | null>(null);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [workspaceId, setWorkspaceId] = useState("");
  const [sources, setSources] = useState<SourceProgress[] | null>(null);
  const [sourcesError, setSourcesError] = useState<string | null>(null);
  const [turns, setTurns] = useState<ChatTurn[]>([]);
  const [input, setInput] = useState("");
  const [busy, setBusy] = useState(false);
  const abort = useRef<AbortController | null>(null);
  const bottom = useRef<HTMLDivElement>(null);

  useEffect(() => {
    const ctl = new AbortController();
    fetchWorkspaces(ctl.signal)
      .then((list) => {
        setWorkspaces(list);
        setWorkspaceId((cur) => cur || list[0]?.id || "");
      })
      .catch((e: Error) => {
        if (!ctl.signal.aborted) setLoadError(e.message);
      });
    return () => ctl.abort();
  }, []);

  useEffect(() => {
    if (!workspaceId) return;
    const ctl = new AbortController();
    let timer: ReturnType<typeof setTimeout> | undefined;
    setSources(null);
    setSourcesError(null);
    const load = () =>
      fetchSources(workspaceId, ctl.signal)
        .then((list) => {
          setSources(list);
          setSourcesError(null);
          if (list.some((s) => s.videos_pending > 0)) timer = setTimeout(load, SOURCES_POLL_MS);
        })
        .catch((e: Error) => {
          if (!ctl.signal.aborted) setSourcesError(e.message);
        });
    load();
    return () => {
      ctl.abort();
      clearTimeout(timer);
    };
  }, [workspaceId]);

  useEffect(() => bottom.current?.scrollIntoView?.({ behavior: "smooth" }), [turns]);

  function patchLast(patch: (a: Assistant) => Assistant) {
    setTurns((t) => {
      const last = t[t.length - 1];
      return last?.role === "assistant" ? [...t.slice(0, -1), patch(last)] : t;
    });
  }

  async function send(e: FormEvent) {
    e.preventDefault();
    const question = input.trim();
    if (!question || busy || !workspaceId) return;
    const history = [...turns, { role: "user" as const, content: question }];
    setTurns([...history, { role: "assistant", content: "", citations: [], status: "streaming" }]);
    setInput("");
    setBusy(true);
    const ctl = new AbortController();
    abort.current = ctl;
    try {
      const payload = history.map(({ role, content }) => ({ role, content }));
      for await (const ev of streamAnswer(workspaceId, payload, ctl.signal)) {
        if (ev.type === "token") patchLast((a) => ({ ...a, content: a.content + ev.text }));
        else if (ev.type === "citation") patchLast((a) => ({ ...a, citations: [...a.citations, ev.citation] }));
        else if (ev.type === "error") patchLast((a) => ({ ...a, status: "error", error: ev.message }));
        else patchLast((a) => (a.status === "error" ? a : { ...a, status: "done" }));
      }
      patchLast((a) => (a.status === "streaming" ? { ...a, status: "done" } : a));
    } catch (err) {
      if (!ctl.signal.aborted) patchLast((a) => ({ ...a, status: "error", error: (err as Error).message }));
    } finally {
      setBusy(false);
    }
  }

  const empty = workspaces !== null && workspaces.length === 0;

  return (
    <div className="mx-auto flex h-screen max-w-3xl flex-col gap-4 p-4 text-slate-900">
      <header className="flex items-center justify-between gap-4">
        <h1 className="text-xl font-semibold">Tubelore</h1>
        {workspaces && workspaces.length > 0 && (
          <select
            aria-label="Workspace"
            value={workspaceId}
            onChange={(e) => {
              setWorkspaceId(e.target.value);
              setTurns([]);
            }}
            disabled={busy}
            className="rounded border border-slate-300 bg-white px-2 py-1"
          >
            {workspaces.map((w) => (
              <option key={w.id} value={w.id}>
                {w.name} ({w.videos_indexed} videos)
              </option>
            ))}
          </select>
        )}
      </header>

      {loadError && <p role="alert" className="rounded bg-red-50 p-3 text-red-700">{loadError}</p>}
      {workspaces === null && !loadError && <p className="text-slate-500">Loading workspaces…</p>}
      {workspaceId && (sources || sourcesError) && (
        <details className="rounded border border-slate-200 bg-white px-3 py-2">
          <summary className="cursor-pointer text-sm font-medium text-slate-700">Sources</summary>
          <div className="mt-2">
            {sourcesError ? (
              <p className="text-sm text-red-700">{sourcesError}</p>
            ) : (
              <SourcesPanel sources={sources!} />
            )}
          </div>
        </details>
      )}
      {empty && (
        <p className="rounded bg-amber-50 p-3 text-amber-800">
          No workspaces yet. Run <code className="font-mono">tubelore-worker</code> to index a channel.
        </p>
      )}

      <main className="flex-1 space-y-4 overflow-y-auto">
        {turns.map((t, i) =>
          t.role === "user" ? (
            <div key={i} className="ml-auto max-w-prose rounded-lg bg-indigo-600 px-4 py-2 text-white">
              {t.content}
            </div>
          ) : (
            <AssistantMessage key={i} text={t.content} citations={t.citations} status={t.status} error={t.error} />
          ),
        )}
        <div ref={bottom} />
      </main>

      <form onSubmit={send} className="flex gap-2">
        <input
          aria-label="Question"
          value={input}
          onChange={(e) => setInput(e.target.value)}
          maxLength={4000}
          placeholder="Ask about the indexed videos…"
          disabled={!workspaceId}
          className="flex-1 rounded border border-slate-300 px-3 py-2 disabled:bg-slate-100"
        />
        <button
          type="submit"
          disabled={busy || !input.trim() || !workspaceId}
          className="rounded bg-indigo-600 px-4 py-2 text-white disabled:opacity-50"
        >
          Send
        </button>
      </form>
    </div>
  );
}
