import type { SourceProgress, Usage, User, Workspace } from "../../lib/types";
import { Avatar } from "./Avatar";
import type { SourceActions } from "../SourceMenu";
import { ChannelsSection } from "./ChannelsSection";
import { NewWorkspace } from "./NewWorkspace";
import { SettingsIcon } from "./SettingsIcon";
import { UsageMeter } from "./UsageMeter";
import { WorkspaceList } from "./WorkspaceList";

export function Brand() {
  return (
    <div className="flex items-center gap-2.5 px-2 font-serif text-xl font-semibold leading-none tracking-tight">
      <svg width="26" height="26" viewBox="0 0 26 26" aria-hidden="true" className="flex-none">
        <rect x="1" y="4" width="24" height="18" rx="5" className="fill-accent" />
        <path d="M7 10h12M7 14h8M7 18h10" className="stroke-paper" strokeWidth="2" strokeLinecap="round" />
      </svg>
      Tubelore
    </div>
  );
}

export interface RailProps {
  user: User;
  usage: Usage | null;
  workspaces: Workspace[] | null;
  activeId: string;
  busy: boolean;
  onSelect: (id: string) => void;
  onCreate: (name: string) => Promise<void>;
  /** Sources of the active workspace; the Channels section appears once they are loaded. */
  sources?: SourceProgress[] | null;
  /** Source whose library is open, if any. */
  libraryId?: string | null;
  onOpenLibrary?: (sourceId: string | null) => void;
  onAddSource?: (ref: string) => Promise<void>;
  sourceActions?: SourceActions;
  /** With `onDeleteWorkspace`, each workspace gets a rename/delete menu. */
  onRenameWorkspace?: (id: string, name: string) => Promise<void>;
  onDeleteWorkspace?: (workspace: Workspace) => void;
  onOpenSettings: () => void;
  onSignOut: () => void;
  /** Current main view and how to switch it; the switcher shows only with both. */
  view?: "chat" | "library";
  onViewChange?: (view: "chat" | "library") => void;
}

/** Desktop navigation column: workspaces, usage and account. */
export function Rail({ user, usage, workspaces, activeId, busy, onSelect, onCreate, sources, libraryId = null, onOpenLibrary, onAddSource, sourceActions, onRenameWorkspace, onDeleteWorkspace, onOpenSettings, onSignOut, view, onViewChange }: RailProps) {
  return (
    <nav aria-label="Workspaces" className="flex min-h-0 flex-col gap-5 overflow-y-auto border-r border-line bg-paper-2 px-3.5 py-5">
      <Brand />
      <div>
        <h2 className="mx-2 mb-1.5 text-xs font-semibold uppercase leading-none tracking-wider text-muted">Workspaces</h2>
        <WorkspaceList workspaces={workspaces ?? []} activeId={activeId} disabled={busy} onSelect={onSelect} onRename={onRenameWorkspace} onDelete={onDeleteWorkspace} />
      </div>
      {workspaces && workspaces.length > 0 && <NewWorkspace onCreate={onCreate} />}
      {activeId && view && onViewChange && (
        <div className="grid gap-0.5">
          {(["chat", "library"] as const).map((v) => (
            <button
              key={v}
              type="button"
              aria-current={view === v ? "page" : undefined}
              onClick={() => onViewChange(v)}
              className={`rounded-lg px-2.5 py-2 text-left text-sm ${
                view === v ? "bg-surface font-semibold text-ink ring-1 ring-line" : "text-ink-2 hover:bg-paper-hover"
              }`}
            >
              {v === "chat" ? "Ask" : "Library"}
            </button>
          ))}
        </div>
      )}
      {sources && onOpenLibrary && onAddSource && (
        <ChannelsSection sources={sources} activeId={libraryId} onOpen={onOpenLibrary} onAddSource={onAddSource} actions={sourceActions} />
      )}
      <div className="mt-auto grid gap-3">
        <UsageMeter usage={usage} onOwnKey={onOpenSettings} />
        <div className="flex items-center gap-2.5 px-2 py-1.5">
          <Avatar user={user} />
          <span title={user.email} className="flex-1 truncate text-sm font-medium">
            {user.name}
          </span>
          <button
            type="button"
            aria-label="Settings"
            onClick={onOpenSettings}
            className="grid size-9 flex-none place-items-center whitespace-nowrap rounded-lg text-ink-2 hover:bg-paper-hover"
          >
            <SettingsIcon />
          </button>
        </div>
        <button
          type="button"
          onClick={onSignOut}
          className="whitespace-nowrap rounded-lg border border-line-strong px-3 py-1.5 text-sm text-ink-2 hover:bg-paper-hover"
        >
          Sign out
        </button>
      </div>
    </nav>
  );
}
