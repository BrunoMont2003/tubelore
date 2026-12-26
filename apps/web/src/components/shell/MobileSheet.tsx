import type { ReactNode } from "react";
import type { SourceProgress, Usage, Workspace } from "../../lib/types";
import { AddForm } from "../AddForm";
import type { SourceActions } from "../SourceMenu";
import { SourcesPanel } from "../SourcesPanel";
import { NewWorkspace } from "./NewWorkspace";
import { Sheet } from "./Sheet";
import { WorkspaceList } from "./WorkspaceList";

export interface MobileSheetProps {
  workspaces: Workspace[];
  activeId: string;
  workspaceName: string;
  busy: boolean;
  sources: SourceProgress[] | null;
  sourcesError: string | null;
  usage: Usage | null;
  onSelect: (id: string) => void;
  onCreate: (name: string) => Promise<void>;
  onAddSource: (ref: string) => Promise<void>;
  onRemoveSource: (s: SourceProgress) => void;
  sourceActions: SourceActions;
  onRenameWorkspace: (id: string, name: string) => Promise<void>;
  onDeleteWorkspace: (workspace: Workspace) => void;
  onOpenSettings: () => void;
  onSignOut: () => void;
  onClose: () => void;
}

function Section({ title, children }: { title: string; children: ReactNode }) {
  return (
    <section className="grid gap-2">
      <h2 className="font-serif text-lg font-semibold leading-tight">{title}</h2>
      {children}
    </section>
  );
}

/** Mobile navigation: workspaces, the current sources and the add-source form in one sheet. */
export function MobileSheet(p: MobileSheetProps) {
  return (
    <Sheet label="Workspaces and sources" onClose={p.onClose}>
      <Section title="Workspaces">
        <WorkspaceList
          workspaces={p.workspaces}
          activeId={p.activeId}
          disabled={p.busy}
          onSelect={(id) => {
            p.onSelect(id);
            p.onClose();
          }}
          onRename={p.onRenameWorkspace}
          onDelete={p.onDeleteWorkspace}
        />
        <NewWorkspace onCreate={p.onCreate} />
      </Section>
      {p.activeId && (
        <Section title={`Sources in ${p.workspaceName}`}>
          {p.sourcesError ? (
            <p className="text-sm text-danger">{p.sourcesError}</p>
          ) : p.sources ? (
            <SourcesPanel sources={p.sources} onRemove={p.onRemoveSource} actions={p.sourceActions} />
          ) : (
            <p className="text-sm text-muted">Loading sources…</p>
          )}
          <AddForm
            label="Channel, playlist or video"
            submitLabel="Add source"
            placeholder="Channel URL, @handle, playlist or video URL"
            onSubmit={p.onAddSource}
          />
        </Section>
      )}
      <div className="flex flex-wrap items-center gap-2">
        <button
          type="button"
          onClick={p.onOpenSettings}
          className="whitespace-nowrap rounded-lg border border-line-strong px-3 py-1.5 text-sm text-ink-2 hover:bg-paper-hover"
        >
          Settings
        </button>
        <button
          type="button"
          onClick={p.onSignOut}
          className="whitespace-nowrap rounded-lg border border-line-strong px-3 py-1.5 text-sm text-ink-2 hover:bg-paper-hover"
        >
          Sign out
        </button>
        {p.usage && !p.usage.byok && (
          <button type="button" onClick={p.onOpenSettings} className="text-[13px] text-accent hover:underline">
            Use your own API key
          </button>
        )}
      </div>
    </Sheet>
  );
}
