import { useEffect, useRef, useState, type FormEvent } from "react";
import { AssistantMessage } from "./components/AssistantMessage";
import { AddForm } from "./components/AddForm";
import { SignIn } from "./components/SignIn";
import { Settings } from "./components/Settings";
import { Onboarding } from "./components/Onboarding";
import type { SourceActions } from "./components/SourceMenu";
import { Toast, type ToastMessage } from "./components/Toast";
import { Composer } from "./components/chat/Composer";
import { EvidencePanel } from "./components/chat/EvidencePanel";
import { QuotaNotice } from "./components/chat/QuotaNotice";
import { ConversationHeader } from "./components/shell/ConversationHeader";
import { MobileSheet } from "./components/shell/MobileSheet";
import { LibraryView } from "./components/library/LibraryView";
import { Rail } from "./components/shell/Rail";
import { TopBar } from "./components/shell/TopBar";
import { useIsDesktop } from "./components/shell/useMediaQuery";
import { ViewTabs, type View } from "./components/shell/ViewTabs";
import {
  addSource,
  createWorkspace,
  deleteWorkspace,
  fetchMe,
  fetchSources,
  fetchUsage,
  fetchWorkspaces,
  QuotaExceededError,
  moveSource,
  removeSource,
  renameWorkspace,
  setSourceSync,
  signOut,
  streamAnswer,
  syncSourceNow,
  UnauthorizedError,
} from "./lib/api";
import type { ChatTurn, SourceProgress, Usage, User, Workspace } from "./lib/types";

type Assistant = Extract<ChatTurn, { role: "assistant" }>;

/** How often source progress refreshes while some videos are still being ingested. */
const SOURCES_POLL_MS = 30_000;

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

  if (sessionError) return <p role="alert" className="m-4 rounded-lg bg-danger-soft p-3 text-danger">{sessionError}</p>;
  if (user === undefined) return <p className="m-4 text-muted">Loading…</p>;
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
  const [activeCitation, setActiveCitation] = useState<number | null>(null);
  const [sheetOpen, setSheetOpen] = useState(false);
  const [view, setView] = useState<View>("chat");
  /** Source the library is filtered to; null shows every channel. */
  const [librarySource, setLibrarySource] = useState<string | null>(null);
  const [toast, setToast] = useState<ToastMessage | null>(null);
  const desktop = useIsDesktop();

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
    setActiveCitation(null);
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
    setView("chat");
    // The sources effect only reloads when the id changes, so the current workspace must keep its state.
    if (id === workspaceId) return;
    setWorkspaceId(id);
    setSources(null);
    setSourcesError(null);
    setTurns([]);
    setActiveCitation(null);
    setDeep(false);
    setLibrarySource(null);
  }

  /** Opens the library; `undefined` keeps the current channel filter. */
  function openLibrary(sourceId?: string | null) {
    if (sourceId !== undefined) setLibrarySource(sourceId);
    setView("library");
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
      setLibrarySource((cur) => (cur === source.id ? null : cur));
      setRefresh((n) => n + 1);
    } catch (e) {
      if (!expired(e)) setSourcesError((e as Error).message);
    }
  }

  /** Counts in the rail follow what changed server side (videos excluded, sources moved or removed). */
  function reloadWorkspaces() {
    fetchWorkspaces()
      .then(setWorkspaces)
      .catch((e: Error) => void expired(e));
  }

  /** Runs a management call; an expired session signs out, any other failure becomes a toast. */
  async function manage(run: () => Promise<void>) {
    try {
      await run();
    } catch (e) {
      if (!expired(e)) setToast({ kind: "error", text: (e as Error).message });
    }
  }

  async function rename(id: string, name: string) {
    try {
      const renamed = await renameWorkspace(id, name);
      setWorkspaces((list) => list?.map((w) => (w.id === id ? { ...w, name: renamed.name } : w)) ?? list);
    } catch (e) {
      // The rename form shows other failures under its field.
      if (expired(e)) return;
      throw e;
    }
  }

  async function removeWorkspace(w: Workspace) {
    if (!window.confirm(`Delete "${w.name}"? Its sources and indexed videos are removed. This cannot be undone.`)) return;
    await manage(async () => {
      await deleteWorkspace(w.id);
      const left = (workspaces ?? []).filter((x) => x.id !== w.id);
      setWorkspaces(left);
      if (w.id === workspaceId) {
        const next = left[0];
        if (next) selectWorkspace(next.id);
        else {
          setWorkspaceId("");
          setSources(null);
          setSourcesError(null);
          setTurns([]);
          setActiveCitation(null);
          setDeep(false);
          setLibrarySource(null);
          setView("chat");
        }
      }
      reloadWorkspaces();
    });
  }

  const sourceActions: SourceActions = {
    moveTargets: (workspaces ?? []).filter((w) => w.id !== workspaceId),
    onToggleSync: (s) =>
      void manage(async () => {
        const paused = s.sync_enabled !== false;
        await setSourceSync(workspaceId, s.id, !paused);
        setToast({ kind: "info", text: paused ? "Auto-sync paused" : "Auto-sync resumed" });
        setRefresh((n) => n + 1);
      }),
    onSyncNow: (s) =>
      void manage(async () => {
        const { queued } = await syncSourceNow(workspaceId, s.id);
        setToast({ kind: "info", text: queued ? "Sync queued" : "A sync is already queued or running" });
        setRefresh((n) => n + 1);
      }),
    onMove: (s, targetId) =>
      void manage(async () => {
        await moveSource(workspaceId, s.id, targetId);
        const target = workspaces?.find((w) => w.id === targetId);
        setToast({ kind: "info", text: `Moved to ${target?.name ?? "the other workspace"}` });
        setLibrarySource((cur) => (cur === s.id ? null : cur));
        setRefresh((n) => n + 1);
        reloadWorkspaces();
      }),
  };

  async function logout() {
    try {
      await signOut();
    } catch (e) {
      if (!expired(e)) return setLoadError((e as Error).message);
    }
    onSignedOut();
  }

  const workspace = workspaces?.find((w) => w.id === workspaceId);
  const lastAssistant = turns.map((t) => t.role).lastIndexOf("assistant");
  const latestCitations = (turns[lastAssistant] as Assistant | undefined)?.citations ?? [];
  const showOnboarding = turns.length === 0 && (empty || (!!workspaceId && sources !== null && sources.length === 0));
  const videosIndexed = sources ? sources.reduce((n, s) => n + s.videos_indexed, 0) : (workspace?.videos_indexed ?? 0);
  const deepHint = deep
    ? usage?.byok
      ? "Deep mode searches several times."
      : `Deep mode searches several times. Uses ${usage?.deep_cost ?? 3} questions.`
    : null;

  function openSettings() {
    setSheetOpen(false);
    setSettingsOpen(true);
  }

  const conversation = (
    <section aria-label="Conversation" className="flex min-h-0 min-w-0 flex-1 flex-col">
      {desktop && (
        <ConversationHeader
          title={workspace?.name ?? "Tubelore"}
          videosIndexed={videosIndexed}
          sources={workspaceId ? sources : null}
          sourcesError={workspaceId ? sourcesError : null}
          onAddSource={add}
          onRemoveSource={remove}
          sourceActions={sourceActions}
          onBrowseLibrary={() => openLibrary()}
        />
      )}
      <div className="min-h-0 flex-1 overflow-y-auto px-4 pb-3 pt-5 lg:px-10 lg:pt-7">
        <div className="mx-auto grid max-w-[680px] gap-6">
          {loadError && (
            <p role="alert" className="rounded-lg bg-danger-soft p-3 text-danger">
              {loadError}
            </p>
          )}
          {workspaces === null && !loadError && <p className="text-muted">Loading workspaces…</p>}
          {showOnboarding && (
            <Onboarding workspaceName={empty ? null : (workspace?.name ?? null)} onCreate={create} onAddSource={add} />
          )}
          {turns.map((t, i) =>
            t.role === "user" ? (
              <div
                key={i}
                className="max-w-[88%] justify-self-end whitespace-pre-wrap rounded-2xl rounded-br-sm bg-ink px-4 py-3 text-paper lg:max-w-[80%]"
              >
                {t.content}
              </div>
            ) : (
              <AssistantMessage
                key={i}
                text={t.content}
                citations={t.citations}
                status={t.status}
                error={t.error}
                steps={t.steps}
                notice={t.notice}
                inlineCitations={!desktop}
                activeCitation={i === lastAssistant ? activeCitation : null}
                onCitationActive={i === lastAssistant ? setActiveCitation : undefined}
              />
            ),
          )}
          {quotaNotice && <QuotaNotice message={quotaNotice} onAddKey={() => setSettingsOpen(true)} />}
          <div ref={bottom} />
        </div>
      </div>
      {!empty && (
        <div className="flex-none border-t border-line bg-surface px-3 pb-5 pt-2.5 lg:border-0 lg:bg-transparent lg:px-10 lg:pb-5.5 lg:pt-3.5">
          <Composer
            value={input}
            onChange={setInput}
            onSubmit={send}
            deep={deep}
            onDeepChange={setDeep}
            disabled={!workspaceId}
            sending={busy}
            hint={deepHint}
            placeholder={workspace ? `Ask about the videos in ${workspace.name}…` : "Ask about the indexed videos…"}
          />
        </div>
      )}
    </section>
  );

  const showLibrary = view === "library";
  const library = (
    <LibraryView
      key={workspaceId}
      workspaceId={workspaceId}
      sources={workspaceId ? sources : null}
      sourcesError={workspaceId ? sourcesError : null}
      sourceId={librarySource}
      onSourceChange={setLibrarySource}
      desktop={desktop}
      onAsk={() => setView("chat")}
      onAddSource={add}
      onRemoveSource={remove}
      sourceActions={sourceActions}
      onVideosChanged={() => {
        setRefresh((n) => n + 1);
        reloadWorkspaces();
      }}
      notify={setToast}
      expired={expired}
    />
  );

  return (
    <div
      className={`flex h-dvh flex-col bg-paper text-ink lg:grid ${
        showLibrary ? "lg:grid-cols-[264px_minmax(0,1fr)]" : "lg:grid-cols-[264px_minmax(0,1fr)_392px]"
      }`}
    >
      {desktop ? (
        <Rail
          user={user}
          usage={usage}
          workspaces={workspaces}
          activeId={workspaceId}
          busy={busy}
          onSelect={selectWorkspace}
          onCreate={create}
          sources={workspaceId ? sources : null}
          libraryId={showLibrary ? librarySource : null}
          onOpenLibrary={openLibrary}
          view={view}
          onViewChange={(v) => (v === "library" ? openLibrary() : setView("chat"))}
          onAddSource={add}
          sourceActions={sourceActions}
          onRenameWorkspace={rename}
          onDeleteWorkspace={removeWorkspace}
          onOpenSettings={openSettings}
          onSignOut={logout}
        />
      ) : (
        <TopBar user={user} usage={usage} title={workspace?.name ?? "Tubelore"} onMenu={() => setSheetOpen(true)} />
      )}
      {!desktop && <ViewTabs view={view} channels={workspaceId && sources ? sources.length : null} onChange={setView} />}
      {showLibrary ? library : conversation}
      {desktop && !showLibrary && <EvidencePanel citations={latestCitations} active={activeCitation} />}
      {!desktop && sheetOpen && (
        <MobileSheet
          workspaces={workspaces ?? []}
          activeId={workspaceId}
          workspaceName={workspace?.name ?? ""}
          busy={busy}
          sources={sources}
          sourcesError={sourcesError}
          usage={usage}
          onSelect={selectWorkspace}
          onCreate={create}
          onAddSource={add}
          onRemoveSource={remove}
          sourceActions={sourceActions}
          onRenameWorkspace={rename}
          onDeleteWorkspace={removeWorkspace}
          onOpenSettings={openSettings}
          onSignOut={logout}
          onClose={() => setSheetOpen(false)}
        />
      )}
      {toast && <Toast toast={toast} onDismiss={() => setToast(null)} />}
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
