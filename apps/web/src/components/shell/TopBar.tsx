import type { Usage, User } from "../../lib/types";
import { Avatar } from "./Avatar";
import { usageLabel } from "./usage";

/** Mobile header: menu button, workspace title with usage line, avatar. */
export function TopBar({
  user,
  usage,
  title,
  onMenu,
}: {
  user: User;
  usage: Usage | null;
  title: string;
  onMenu: () => void;
}) {
  return (
    <header className="flex items-center gap-2.5 border-b border-line bg-paper-2 px-3.5 py-2.5">
      <button
        type="button"
        aria-label="Open workspaces and sources"
        onClick={onMenu}
        className="grid size-9 flex-none place-items-center rounded-lg text-ink-2 hover:bg-paper-hover"
      >
        <svg width="20" height="20" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" aria-hidden="true">
          <path d="M4 6h16M4 12h16M4 18h16" />
        </svg>
      </button>
      <div className="min-w-0 flex-1">
        <h1 className="truncate font-serif text-base font-semibold leading-tight">{title}</h1>
        {usage && <p className="truncate text-xs text-muted">{usageLabel(usage)}</p>}
      </div>
      <Avatar user={user} />
    </header>
  );
}
