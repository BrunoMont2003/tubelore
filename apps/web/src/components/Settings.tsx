import { useEffect, useRef, useState, type FormEvent, type KeyboardEvent } from "react";
import {
  ByokUnavailableError,
  deleteApiKey,
  fetchModels,
  getApiKey,
  saveApiKey,
  UnauthorizedError,
} from "../lib/api";
import { TelegramSection } from "./TelegramSection";
import type { ProviderModels, SavedApiKey } from "../lib/types";

const FIELD = "w-full rounded-[10px] border border-line-strong bg-surface px-3 py-2 text-sm text-ink";

/** The gateway returns the last 4 characters; show them masked, and never anything else of the secret. */
function maskedHint(hint: string): string {
  return hint.includes("•") ? hint : `•••• ${hint}`;
}

export function Settings({
  onClose,
  onChanged,
  onExpired,
}: {
  onClose: () => void;
  /** Called after a key was saved or removed so the header usage can refresh. */
  onChanged: () => void;
  onExpired: () => void;
}) {
  const [providers, setProviders] = useState<ProviderModels[] | null>(null);
  const [saved, setSaved] = useState<SavedApiKey | null>(null);
  const [unavailable, setUnavailable] = useState(false);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [provider, setProvider] = useState("");
  const [model, setModel] = useState("");
  const [secret, setSecret] = useState("");
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const dialog = useRef<HTMLDivElement>(null);

  useEffect(() => {
    const opener = document.activeElement as HTMLElement | null;
    dialog.current?.focus();
    return () => opener?.focus?.();
  }, []);

  useEffect(() => {
    const ctl = new AbortController();
    Promise.all([fetchModels(ctl.signal), getApiKey(ctl.signal)])
      .then(([list, current]) => {
        setProviders(list);
        setSaved(current);
        const match = current ? list.find((p) => p.id === current.provider) : undefined;
        const first = match ?? list[0];
        setProvider(first?.id ?? "");
        setModel(match && current ? current.model : (first?.default ?? ""));
      })
      .catch((e: Error) => {
        if (ctl.signal.aborted) return;
        if (e instanceof UnauthorizedError) onExpired();
        else if (e instanceof ByokUnavailableError) setUnavailable(true);
        else setLoadError(e.message);
      });
    return () => ctl.abort();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  function onKeyDown(e: KeyboardEvent) {
    const { key, shiftKey } = e;
    if (key === "Escape") {
      e.stopPropagation();
      onClose();
    } else if (key === "Tab" && dialog.current) {
      // Keep focus inside the modal.
      const items = dialog.current.querySelectorAll<HTMLElement>("button:not(:disabled), input, select");
      const first = items[0];
      const last = items[items.length - 1];
      if (!first || !last) return;
      const active = document.activeElement;
      if (shiftKey && (active === first || active === dialog.current)) {
        e.preventDefault();
        last.focus();
      } else if (!shiftKey && active === last) {
        e.preventDefault();
        first.focus();
      }
    }
  }

  function selectProvider(id: string) {
    setProvider(id);
    setModel(providers?.find((p) => p.id === id)?.default ?? "");
  }

  /** Routes a failure: expired session and disabled BYOK get their own screen, anything else shows inline. */
  function fail(e: unknown) {
    if (e instanceof UnauthorizedError) onExpired();
    else if (e instanceof ByokUnavailableError) setUnavailable(true);
    else setError((e as Error).message);
  }

  async function save(e: FormEvent) {
    e.preventDefault();
    const value = secret.trim();
    if (!value || saving) return;
    setSaving(true);
    setError(null);
    try {
      setSaved(await saveApiKey({ provider, model, api_key: value }));
      setSecret("");
      onChanged();
    } catch (err) {
      fail(err);
    } finally {
      setSaving(false);
    }
  }

  async function remove() {
    if (!window.confirm("Remove your API key? Questions will count against the free daily limit again.")) return;
    setError(null);
    try {
      await deleteApiKey();
      setSaved(null);
      onChanged();
    } catch (err) {
      fail(err);
    }
  }

  const models = providers?.find((p) => p.id === provider)?.models ?? [];
  const savedLabel = saved && (providers?.find((p) => p.id === saved.provider)?.label ?? saved.provider);

  return (
    <div className="fixed inset-0 z-10 flex items-center justify-center bg-ink/40 p-4">
      <div
        ref={dialog}
        role="dialog"
        aria-modal="true"
        aria-labelledby="settings-title"
        tabIndex={-1}
        onKeyDown={onKeyDown}
        className="w-full max-w-md max-h-full space-y-4 overflow-y-auto rounded-[16px] border border-line bg-paper p-6 text-ink shadow-composer outline-none"
      >
        <div className="flex items-center justify-between">
          <h2 id="settings-title" className="font-serif text-xl font-semibold">
            Settings
          </h2>
          <button
            type="button"
            onClick={onClose}
            className="rounded-[10px] border border-line-strong bg-surface px-3 py-1.5 text-sm text-ink-2 hover:bg-paper-hover"
          >
            Close
          </button>
        </div>

        {unavailable ? (
          <p className="text-sm text-ink-2">Own API keys are not enabled on this server.</p>
        ) : loadError ? (
          <p role="alert" className="text-sm text-danger">
            {loadError}
          </p>
        ) : providers === null ? (
          <p className="text-sm text-muted">Loading…</p>
        ) : (
          <>
            <p className="text-sm text-ink-2">
              Use your own API key to ask without the free daily limit. It is stored encrypted and never shown again.
            </p>
            {saved && (
              <div className="flex items-center justify-between gap-3 rounded-[10px] border border-line bg-paper-2 px-3 py-2 text-sm">
                <span>
                  {savedLabel} · {saved.model} · <span className="font-mono">{maskedHint(saved.key_hint)}</span>
                </span>
                <button
                  type="button"
                  onClick={remove}
                  className="rounded-[8px] border border-danger bg-surface px-2 py-1 text-xs text-danger hover:bg-danger-soft"
                >
                  Remove
                </button>
              </div>
            )}
            <form onSubmit={save} className="space-y-3">
              <label className="block text-sm">
                <span className="mb-1 block font-medium text-ink-2">Provider</span>
                <select value={provider} onChange={(e) => selectProvider(e.target.value)} className={FIELD}>
                  {providers.map((p) => (
                    <option key={p.id} value={p.id}>
                      {p.label}
                    </option>
                  ))}
                </select>
              </label>
              <label className="block text-sm">
                <span className="mb-1 block font-medium text-ink-2">Model</span>
                <select value={model} onChange={(e) => setModel(e.target.value)} className={FIELD}>
                  {models.map((m) => (
                    <option key={m} value={m}>
                      {m}
                    </option>
                  ))}
                </select>
              </label>
              <label className="block text-sm">
                <span className="mb-1 block font-medium text-ink-2">API key</span>
                <input
                  type="password"
                  autoComplete="off"
                  value={secret}
                  onChange={(e) => setSecret(e.target.value)}
                  maxLength={500}
                  placeholder={saved ? "Enter a new key to replace it" : undefined}
                  className={FIELD}
                />
              </label>
              {error && (
                <p role="alert" className="text-sm text-danger">
                  {error}
                </p>
              )}
              <button
                type="submit"
                disabled={saving || !secret.trim()}
                className="rounded-[10px] bg-accent px-4 py-2 text-sm font-semibold text-accent-ink disabled:opacity-50"
              >
                Save
              </button>
            </form>
          </>
        )}

        <TelegramSection onExpired={onExpired} />
      </div>
    </div>
  );
}
