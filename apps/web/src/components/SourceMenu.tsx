import type { SourceProgress, Workspace } from "../lib/types";
import { ActionMenu, type MenuAction } from "./ActionMenu";

/** What the owner can do to a source besides removing it; wired to the gateway by the app. */
export interface SourceActions {
  /** Other workspaces of the owner the source can move to. */
  moveTargets: Workspace[];
  onToggleSync: (source: SourceProgress) => void;
  onSyncNow: (source: SourceProgress) => void;
  onMove: (source: SourceProgress, targetId: string) => void;
}

/** "⋯" menu of one source: pause/resume auto-sync, sync now, move to another workspace. */
export function SourceMenu({ source, actions }: { source: SourceProgress; actions: SourceActions }) {
  const paused = source.sync_enabled === false;
  const items: MenuAction[] = [
    { label: paused ? "Resume auto-sync" : "Pause auto-sync", onSelect: () => actions.onToggleSync(source) },
    { label: "Sync now", onSelect: () => actions.onSyncNow(source) },
    ...actions.moveTargets.map((w) => ({ label: `Move to ${w.name}`, onSelect: () => actions.onMove(source, w.id) })),
  ];
  return <ActionMenu label={`Actions for ${source.title || source.youtube_ref}`} actions={items} />;
}
