export type View = "chat" | "library";

/** Mobile Ask/Library switch under the top bar. */
export function ViewTabs({ view, channels, onChange }: { view: View; channels: number | null; onChange: (v: View) => void }) {
  const libraryLabel =
    channels === null ? "Library" : `Library · ${channels} ${channels === 1 ? "channel" : "channels"}`;
  const tab = (id: View, label: string) => (
    <button
      type="button"
      role="tab"
      aria-selected={view === id}
      onClick={() => onChange(id)}
      className={`rounded-full border px-3 py-1.5 text-[13px] ${
        view === id ? "border-ink bg-ink font-semibold text-paper" : "border-line bg-surface text-ink-2"
      }`}
    >
      {label}
    </button>
  );
  return (
    <div role="tablist" aria-label="View" className="flex gap-1.5 border-b border-line bg-paper-2 px-3.5 py-2">
      {tab("chat", "Ask")}
      {tab("library", libraryLabel)}
    </div>
  );
}
