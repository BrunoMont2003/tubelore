import { useState, type FormEvent, type KeyboardEvent } from "react";
import type { Workspace } from "../../lib/types";
import { ActionMenu } from "../ActionMenu";

/** Inline rename form: Enter saves, Escape cancels, a failure stays visible under the field. */
function RenameForm({ workspace, onSave, onCancel }: { workspace: Workspace; onSave: (name: string) => Promise<void>; onCancel: () => void }) {
  const [value, setValue] = useState(workspace.name);
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);

  async function submit(ev: FormEvent) {
    ev.preventDefault();
    const name = value.trim();
    if (!name || busy) return;
    if (name === workspace.name) return onCancel();
    setBusy(true);
    setError(null);
    try {
      await onSave(name);
    } catch (err) {
      setError((err as Error).message);
      setBusy(false);
    }
  }

  return (
    <form
      onSubmit={submit}
      onKeyDown={(ev: KeyboardEvent) => ev.key === "Escape" && onCancel()}
      className="grid gap-1.5 rounded-lg bg-surface p-2 ring-1 ring-line"
    >
      <input
        autoFocus
        aria-label="Workspace name"
        value={value}
        maxLength={80}
        onChange={(ev) => setValue(ev.target.value)}
        className="rounded-[8px] border border-line-strong bg-surface px-2.5 py-1.5 text-sm text-ink"
      />
      <div className="flex gap-2">
        <button type="submit" disabled={busy || !value.trim()} className="rounded-[8px] bg-accent px-3 py-1 text-xs font-semibold text-accent-ink disabled:opacity-50">
          Save
        </button>
        <button type="button" onClick={onCancel} className="rounded-[8px] border border-line-strong px-3 py-1 text-xs text-ink-2 hover:bg-paper-hover">
          Cancel
        </button>
      </div>
      {error && (
        <p role="alert" className="text-xs text-danger">
          {error}
        </p>
      )}
    </form>
  );
}

export function WorkspaceList({
  workspaces,
  activeId,
  disabled,
  onSelect,
  onRename,
  onDelete,
}: {
  workspaces: Workspace[];
  activeId: string;
  disabled: boolean;
  onSelect: (id: string) => void;
  /** With `onDelete`, each row gets an actions menu; a rejection is shown under the rename field. */
  onRename?: (id: string, name: string) => Promise<void>;
  /** Asks for confirmation and deletes; the caller owns both. */
  onDelete?: (workspace: Workspace) => void;
}) {
  const [renaming, setRenaming] = useState<string | null>(null);
  return (
    <ul className="grid gap-0.5">
      {workspaces.map((w) => {
        const active = w.id === activeId;
        if (renaming === w.id && onRename) {
          return (
            <li key={w.id}>
              <RenameForm
                workspace={w}
                onCancel={() => setRenaming(null)}
                onSave={async (name) => {
                  await onRename(w.id, name);
                  setRenaming(null);
                }}
              />
            </li>
          );
        }
        return (
          <li key={w.id} className="flex items-center gap-0.5">
            <button
              type="button"
              aria-current={active ? "true" : undefined}
              disabled={disabled}
              onClick={() => onSelect(w.id)}
              className={`flex min-w-0 flex-1 items-baseline justify-between gap-2 rounded-lg px-2.5 py-2 text-left disabled:opacity-60 ${
                active
                  ? "bg-surface font-semibold text-ink ring-1 ring-line"
                  : "text-ink-2 hover:bg-paper-hover"
              }`}
            >
              <span className="truncate">{w.name}</span>
              <small className="font-normal tabular-nums text-muted">{w.videos_indexed}</small>
            </button>
            {onRename && onDelete && (
              <ActionMenu
                label={`Actions for workspace ${w.name}`}
                actions={[
                  { label: "Rename", onSelect: () => setRenaming(w.id) },
                  { label: "Delete…", danger: true, onSelect: () => onDelete(w) },
                ]}
              />
            )}
          </li>
        );
      })}
    </ul>
  );
}
