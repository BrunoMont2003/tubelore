export function QuotaNotice({ message, onAddKey }: { message: string; onAddKey: () => void }) {
  return (
    <div className="max-w-prose rounded-xl border border-line bg-surface px-4 py-3">
      <p role="alert" className="rounded-md bg-warn-soft px-2 py-1 text-sm text-warn">
        {message}
      </p>
      <button type="button" onClick={onAddKey} className="mt-2 rounded-lg bg-accent px-3 py-1.5 text-sm font-semibold text-accent-ink">
        Add your own key
      </button>
    </div>
  );
}
