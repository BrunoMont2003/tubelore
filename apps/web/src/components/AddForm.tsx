import { useState, type FormEvent } from "react";

/** One-input form that trims its value, reports failures inline and clears itself on success. */
export function AddForm({
  label,
  submitLabel,
  placeholder,
  maxLength,
  onSubmit,
}: {
  label: string;
  submitLabel: string;
  placeholder?: string;
  maxLength?: number;
  onSubmit: (value: string) => Promise<void>;
}) {
  const [value, setValue] = useState("");
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);

  async function submit(e: FormEvent) {
    e.preventDefault();
    const trimmed = value.trim();
    if (!trimmed || busy) return;
    setBusy(true);
    setError(null);
    try {
      await onSubmit(trimmed);
      setValue("");
    } catch (err) {
      setError((err as Error).message);
    } finally {
      setBusy(false);
    }
  }

  return (
    <form onSubmit={submit} className="space-y-2">
      <div className="flex gap-2">
        <input
          aria-label={label}
          value={value}
          onChange={(e) => setValue(e.target.value)}
          maxLength={maxLength}
          placeholder={placeholder}
          className="flex-1 rounded-[10px] border border-line-strong bg-surface px-3 py-2 text-sm text-ink placeholder:text-muted"
        />
        <button
          type="submit"
          disabled={busy || !value.trim()}
          className="rounded-[10px] bg-accent px-4 py-2 text-sm font-semibold text-accent-ink disabled:opacity-50"
        >
          {submitLabel}
        </button>
      </div>
      {error && (
        <p role="alert" className="text-sm text-danger">
          {error}
        </p>
      )}
    </form>
  );
}
