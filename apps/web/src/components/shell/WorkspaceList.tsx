import type { Workspace } from "../../lib/types";

export function WorkspaceList({
  workspaces,
  activeId,
  disabled,
  onSelect,
}: {
  workspaces: Workspace[];
  activeId: string;
  disabled: boolean;
  onSelect: (id: string) => void;
}) {
  return (
    <ul className="grid gap-0.5">
      {workspaces.map((w) => {
        const active = w.id === activeId;
        return (
          <li key={w.id}>
            <button
              type="button"
              aria-current={active ? "true" : undefined}
              disabled={disabled}
              onClick={() => onSelect(w.id)}
              className={`flex w-full items-baseline justify-between gap-2 rounded-lg px-2.5 py-2 text-left disabled:opacity-60 ${
                active
                  ? "bg-surface font-semibold text-ink ring-1 ring-line"
                  : "text-ink-2 hover:bg-paper-hover"
              }`}
            >
              <span className="truncate">{w.name}</span>
              <small className="font-normal tabular-nums text-muted">{w.videos_indexed}</small>
            </button>
          </li>
        );
      })}
    </ul>
  );
}
