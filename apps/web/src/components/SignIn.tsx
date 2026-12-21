import { useState } from "react";
import { signInWithGoogle } from "../lib/api";
import { navigate } from "../lib/navigate";

export function SignIn({ notice }: { notice: string | null }) {
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);

  async function start() {
    setBusy(true);
    setError(null);
    try {
      navigate(await signInWithGoogle());
    } catch (e) {
      setError((e as Error).message);
      setBusy(false);
    }
  }

  const message = error ?? notice;
  return (
    <div className="flex min-h-screen items-center justify-center bg-paper p-4 text-ink">
      <div className="flex w-full max-w-sm flex-col gap-5 rounded-[16px] border border-line bg-surface p-8 shadow-composer">
        <div className="flex items-center gap-2.5">
          <svg width="26" height="26" viewBox="0 0 26 26" aria-hidden="true" className="flex-none">
            <rect x="1" y="4" width="24" height="18" rx="5" fill="#9c2f1f" />
            <path d="M7 10h12M7 14h8M7 18h10" stroke="#fbf8f3" strokeWidth="2" strokeLinecap="round" />
          </svg>
          <h1 className="font-serif text-xl font-semibold tracking-tight">Tubelore</h1>
        </div>
        <p className="text-ink-2">Sign in to ask questions about your indexed YouTube videos.</p>
        {message && (
          <p role="alert" className="rounded-[10px] bg-danger-soft p-3 text-sm text-danger">
            {message}
          </p>
        )}
        <button
          type="button"
          onClick={start}
          disabled={busy}
          className="rounded-[10px] bg-accent px-4 py-2.5 font-semibold text-accent-ink disabled:opacity-50"
        >
          Continue with Google
        </button>
      </div>
    </div>
  );
}
