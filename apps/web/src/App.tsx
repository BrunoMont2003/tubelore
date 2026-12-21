import { useEffect, useRef, useState, type FormEvent } from "react";
import { AssistantMessage } from "./components/AssistantMessage";
import { AddForm } from "./components/AddForm";
import { SignIn } from "./components/SignIn";
import { Settings } from "./components/Settings";
import { SourcesPanel } from "./components/SourcesPanel";
import {
  addSource,
  createWorkspace,
  fetchMe,
  fetchSources,
  fetchUsage,
  fetchWorkspaces,
  QuotaExceededError,
  removeSource,
  signOut,
  streamAnswer,
  UnauthorizedError,
} from "./lib/api";
import type { ChatTurn, SourceProgress, Usage, User, Workspace } from "./lib/types";

type Assistant = Extract<ChatTurn, { role: "assistant" }>;

/** How often source progress refreshes while some videos are still being ingested. */
const SOURCES_POLL_MS = 30_000;

const PROVIDER_LABELS: Record<string, string> = {
  groq: "Groq",
  openai: "OpenAI",
  anthropic: "Anthropic",
  gemini: "Google Gemini",
};

/** Header text for the quota, or for the provider whose key is in use. */
function usageLabel(u: Usage): string {
  if (u.byok) return `Using your ${PROVIDER_LABELS[u.byok.provider] ?? u.byok.provider} key`;
  return `${Math.max(u.limit - u.used, 0)} of ${u.limit} free questions left today`;
}

/** Sign-in errors the gateway reports when the Google account has no invite. */
const NO_INVITE_ERRORS = new Set(["unable_to_create_user", "signup_disabled"]);

/** Reads the sign-in failure Better Auth redirected back with, if any. */
function authNotice(): string | null {
  const q = new URLSearchParams(window.location.search);
  const code = q.get("error");
  if (!q.has("auth_error") && !code) return null;
  if (q.has("auth_error") && (!code || NO_INVITE_ERRORS.has(code))) {
    return "This Google account has no invite. Ask the owner for one.";
  }
  return "Sign-in failed. Please try again.";
}

export function App() {
  const [user, setUser] = useState<User | null | undefined>(undefined);
  const [notice] = useState(authNotice);
  const [sessionError, setSessionError] = useState<string | null>(null);

  useEffect(() => {
    const q = new URLSearchParams(window.location.search);
    if (q.has("auth_error") || q.has("error")) window.history.replaceState(null, "", window.location.pathname);
  }, []);

  useEffect(() => {
    const ctl = new AbortController();
    fetchMe(ctl.signal)
      .then(setUser)
      .catch((e: Error) => {
        if (ctl.signal.aborted) return;
        if (e instanceof UnauthorizedError) setUser(null);
        else setSessionError(e.message);
      });
    return () => ctl.abort();
  }, []);

  if (sessionError) return <p role="alert" className="m-4 rounded bg-red-50 p-3 text-red-700">{sessionError}</p>;
  if (user === undefined) return <p className="m-4 text-slate-500">Loading…</p>;
  if (user === null) return <SignIn notice={notice} />;
  return <Chat user={user} onSignedOut={() => setUser(null)} />;
}

function Chat({ user, onSignedOut }: { user: User; onSignedOut: () => void }) {
  const [workspaces, setWorkspaces] = useState<Workspace[] | null>(null);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [workspaceId, setWorkspaceId] = useState("");
  const [sources, setSources] = useState<SourceProgress[] | null>(null);
  const [sourcesError, setSourcesError] = useState<string | null>(null);
  const [turns, setTurns] = useState<ChatTurn[]>([]);
  const [input, setInput] = useState("");
  const [deep, setDeep] = useState(false);
  const [busy, setBusy] = useState(false);
  const abort = useRef<AbortController | null>(null);
  const bottom = useRef<HTMLDivElement>(null);
  const [refresh, setRefresh] = useState(0);
  const [usage, setUsage] = useState<Usage | null>(null);
  const [settingsOpen, setSettingsOpen] = useState(false);
  const [quotaNotice, setQuotaNotice] = useState<string | null>(null);

  /** Routes a failed call: an expired session returns to sign-in, anything else is the caller's to show. */
  function expired(e: unknown): boolean {
    if (!(e instanceof UnauthorizedError)) return false;
    onSignedOut();
    return true;
  }

  /** The header is informational: a failed refresh keeps the last value instead of breaking the page. */
  function refreshUsage() {
    fetchUsage()
      .then(setUsage)
      .catch((e: Error) => void expired(e));
  }

  useEffect(refreshUsage, []);

  useEffect(() => {
    const ctl = new AbortController();
    fetchWorkspaces(ctl.signal)
      .then((list) => {
        setWorkspaces(list);
        setWorkspaceId((cur) => cur || list[0]?.id || "");
      })
      .catch((e: Error) => {
        if (ctl.signal.aborted || expired(e)) return;
        setLoadError(e.message);
      });
    return () => ctl.abort();
  }, []);

  useEffect(() => {
    if (!workspaceId) return;
    const ctl = new AbortController();
    let timer: ReturnType<typeof setTimeout> | undefined;
    const load = () =>
      fetchSources(workspaceId, ctl.signal)
        .then((list) => {
          setSources(list);
          setSourcesError(null);
          // Freshly added sources have no sync timestamp until the worker has listed them.
          if (list.some((s) => s.videos_pending > 0 || s.last_synced_at === null)) timer = setTimeout(load, SOURCES_POLL_MS);
        })
        .catch((e: Error) => {
          if (ctl.signal.aborted || expired(e)) return;
          setSourcesError(e.message);
        });
    load();
    return () => {
      ctl.abort();
      clearTimeout(timer);
    };
  }, [workspaceId, refresh]);

  // Braces matter: Chrome 159+ returns a Promise from scrollIntoView, which React would call as the cleanup.
  useEffect(() => {
    bottom.current?.scrollIntoView?.({ behavior: "smooth" });
  }, [turns]);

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
    setTurns([...history, { role: "assistant", content: "", citations: [], status: "streaming", steps: [] }]);
    setInput("");
    setQuotaNotice(null);
    setBusy(true);
    const ctl = new AbortController();
    abort.current = ctl;
    try {
      const payload = history.map(({ role, content }) => ({ role, content }));
      for await (const ev of streamAnswer(workspaceId, payload, ctl.signal, { deep })) {
        if (ev.type === "step") patchLast((a) => ({ ...a, steps: [...a.steps, { tool: ev.tool, input: ev.input }] }));
        else if (ev.type === "notice") patchLast((a) => ({ ...a, notice: ev.message }));
        else if (ev.type === "token") patchLast((a) => ({ ...a, content: a.content + ev.text }));
        else if (ev.type === "citation") patchLast((a) => ({ ...a, citations: [...a.citations, ev.citation] }));
        else if (ev.type === "error") patchLast((a) => ({ ...a, status: "error", error: ev.message }));
        else patchLast((a) => (a.status === "error" ? a : { ...a, status: "done" }));
      }
      patchLast((a) => (a.status === "streaming" ? { ...a, status: "done" } : a));
      refreshUsage();
    } catch (err) {
      if (err instanceof QuotaExceededError) {
        // Nothing was answered: drop the exchange and give the question back.
        setTurns((t) => t.slice(0, -2));
        setInput(question);
        setQuotaNotice(err.message);
        refreshUsage();
      } else if (!ctl.signal.aborted && !expired(err)) {
        patchLast((a) => ({ ...a, status: "error", error: (err as Error).message }));
      }
    } finally {
      setBusy(false);
    }
  }

  const empty = workspaces !== null && workspaces.length === 0;

  function selectWorkspace(id: string) {
    setWorkspaceId(id);
    setSources(null);
    setSourcesError(null);
    setTurns([]);
    setDeep(false);
  }

  async function create(name: string) {
    try {
      const ws = await createWorkspace(name);
      setWorkspaces((list) => [...(list ?? []), ws]);
      selectWorkspace(ws.id);
    } catch (e) {
      if (!expired(e)) throw e;
    }
  }

  async function add(ref: string) {
    try {
      await addSource(workspaceId, ref);
      setRefresh((n) => n + 1);
    } catch (e) {
      if (!expired(e)) throw e;
    }
  }

  async function remove(source: SourceProgress) {
    if (!window.confirm(`Remove "${source.title || source.youtube_ref}" from this workspace?`)) return;
    try {
      await removeSource(workspaceId, source.id);
      setRefresh((n) => n + 1);
    } catch (e) {
      if (!expired(e)) setSourcesError((e as Error).message);
    }
  }

  async function logout() {
    try {
      await signOut();
    } catch (e) {
      if (!expired(e)) return setLoadError((e as Error).message);
    }
    onSignedOut();
  }

  return (
    <div className="mx-auto flex h-screen max-w-3xl flex-col gap-4 p-4 text-slate-900">
      <header className="flex flex-wrap items-center justify-between gap-x-4 gap-y-2">
        <h1 className="text-xl font-semibold">Tubelore</h1>
        <div className="flex flex-wrap items-center gap-3">
          {workspaces && workspaces.length > 0 && (
            <select
              aria-label="Workspace"
              value={workspaceId}
              onChange={(e) => selectWorkspace(e.target.value)}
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
          {usage && <span className="whitespace-nowrap text-xs text-slate-600">{usageLabel(usage)}</span>}
          <span className="flex flex-col text-right text-xs leading-tight text-slate-600">
            <span className="font-medium text-slate-800">{user.name}</span>
            <span>{user.email}</span>
          </span>
          <button
            type="button"
            onClick={() => setSettingsOpen(true)}
            className="whitespace-nowrap rounded border border-slate-300 px-2 py-1 text-sm text-slate-700 hover:bg-slate-50"
          >
            Settings
          </button>
          <button
            type="button"
            onClick={logout}
            className="whitespace-nowrap rounded border border-slate-300 px-2 py-1 text-sm text-slate-700 hover:bg-slate-50"
          >
            Sign out
          </button>
        </div>
      </header>

      {loadError && <p role="alert" className="rounded bg-red-50 p-3 text-red-700">{loadError}</p>}
      {workspaces === null && !loadError && <p className="text-slate-500">Loading workspaces…</p>}
      {workspaceId && (sources || sourcesError) && (
        <details className="rounded border border-slate-200 bg-white px-3 py-2">
          <summary className="cursor-pointer text-sm font-medium text-slate-700">Sources</summary>
          <div className="mt-2 space-y-3">
            {sourcesError ? (
              <p className="text-sm text-red-700">{sourcesError}</p>
            ) : (
              <SourcesPanel sources={sources!} onRemove={remove} />
            )}
            <AddForm
              label="Channel, playlist or video"
              submitLabel="Add source"
              placeholder="Channel URL, @handle, playlist or video URL"
              onSubmit={add}
            />
          </div>
        </details>
      )}
      {empty ? (
        <div className="space-y-2 rounded bg-amber-50 p-3 text-amber-800">
          <p>No workspaces yet. Create one to start adding sources.</p>
          <AddForm label="Workspace name" submitLabel="Create workspace" maxLength={80} onSubmit={create} />
        </div>
      ) : (
        workspaces !== null && (
          <details className="rounded border border-slate-200 bg-white px-3 py-2">
            <summary className="cursor-pointer text-sm font-medium text-slate-700">New workspace</summary>
            <div className="mt-2">
              <AddForm label="Workspace name" submitLabel="Create workspace" maxLength={80} onSubmit={create} />
            </div>
          </details>
        )
      )}

      <main className="flex-1 space-y-4 overflow-y-auto">
        {turns.map((t, i) =>
          t.role === "user" ? (
            <div key={i} className="ml-auto max-w-prose rounded-lg bg-indigo-600 px-4 py-2 text-white">
              {t.content}
            </div>
          ) : (
            <AssistantMessage key={i} text={t.content} citations={t.citations} status={t.status} error={t.error} steps={t.steps} notice={t.notice} />
          ),
        )}
        {quotaNotice && (
          <div className="max-w-prose rounded-lg bg-white px-4 py-3 shadow-sm ring-1 ring-slate-200">
            <p role="alert" className="rounded bg-amber-50 px-2 py-1 text-sm text-amber-800">
              {quotaNotice}
            </p>
            <button
              type="button"
              onClick={() => setSettingsOpen(true)}
              className="mt-2 rounded bg-indigo-600 px-3 py-1.5 text-sm text-white"
            >
              Add your own key
            </button>
          </div>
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
        <button
          type="button"
          aria-pressed={deep}
          onClick={() => setDeep((d) => !d)}
          className={`rounded border px-3 py-2 ${deep ? "border-indigo-600 bg-indigo-50 text-indigo-700" : "border-slate-300 text-slate-700"}`}
        >
          Deep
        </button>
      </form>
      {deep && (
        <p className="-mt-2 text-xs text-slate-600">
          {usage?.byok ? "Deep mode searches several times." : `Deep mode searches several times. Uses ${usage?.deep_cost ?? 3} questions.`}
        </p>
      )}
      {settingsOpen && (
        <Settings
          onClose={() => setSettingsOpen(false)}
          onChanged={() => {
            refreshUsage();
            setQuotaNotice(null);
          }}
          onExpired={() => {
            setSettingsOpen(false);
            onSignedOut();
          }}
        />
      )}
    </div>
  );
}
