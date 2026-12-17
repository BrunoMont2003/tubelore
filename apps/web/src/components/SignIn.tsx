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
    <div className="mx-auto flex h-screen max-w-sm flex-col justify-center gap-4 p-4 text-slate-900">
      <h1 className="text-xl font-semibold">Tubelore</h1>
      <p className="text-slate-600">Sign in to ask questions about your indexed YouTube videos.</p>
      {message && (
        <p role="alert" className="rounded bg-red-50 p-3 text-red-700">
          {message}
        </p>
      )}
      <button
        type="button"
        onClick={start}
        disabled={busy}
        className="rounded bg-indigo-600 px-4 py-2 text-white disabled:opacity-50"
      >
        Continue with Google
      </button>
    </div>
  );
}
