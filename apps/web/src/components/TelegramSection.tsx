import { useCallback, useEffect, useState } from "react";
import { getTelegram, linkTelegram, TelegramUnavailableError, UnauthorizedError, unlinkTelegram } from "../lib/api";
import { openBlankTab } from "../lib/navigate";
import type { TelegramStatus } from "../lib/types";

const BUTTON = "rounded border border-slate-300 px-2 py-1 text-sm text-slate-700 hover:bg-slate-50";

/** Settings block to link or unlink the Telegram bot; the status refreshes when the window regains focus. */
export function TelegramSection({ onExpired }: { onExpired: () => void }) {
  const [status, setStatus] = useState<TelegramStatus | null>(null);
  const [unavailable, setUnavailable] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [expiryNote, setExpiryNote] = useState(false);
  const [busy, setBusy] = useState(false);
  const [blockedUrl, setBlockedUrl] = useState<string | null>(null);

  /** Routes a failure: expired session and disabled Telegram get their own handling, anything else shows inline. */
  const fail = useCallback(
    (e: unknown) => {
      if (e instanceof UnauthorizedError) onExpired();
      else if (e instanceof TelegramUnavailableError) setUnavailable(true);
      else setError((e as Error).message);
    },
    [onExpired],
  );

  useEffect(() => {
    let ctl = new AbortController();
    const load = () => {
      ctl.abort();
      ctl = new AbortController();
      const signal = ctl.signal;
      getTelegram(signal)
        .then((s) => {
          setStatus(s);
          setError(null);
        })
        .catch((e) => {
          if (!signal.aborted) fail(e);
        });
    };
    load();
    window.addEventListener("focus", load);
    return () => {
      window.removeEventListener("focus", load);
      ctl.abort();
    };
  }, [fail]);

  async function connect() {
    setBusy(true);
    setError(null);
    setBlockedUrl(null);
    // Opened before the request: popup blockers (Safari) reject window.open after an await.
    const tab = openBlankTab();
    try {
      const { url } = await linkTelegram();
      if (tab) tab.location.href = url;
      else setBlockedUrl(url);
      setExpiryNote(true);
    } catch (e) {
      tab?.close();
      fail(e);
    } finally {
      setBusy(false);
    }
  }

  async function disconnect() {
    if (!window.confirm("Disconnect Telegram? The bot will stop answering you until you connect again.")) return;
    setBusy(true);
    setError(null);
    try {
      await unlinkTelegram();
      setStatus({ bot_username: status?.bot_username ?? "", linked: false });
      setExpiryNote(false);
    } catch (e) {
      fail(e);
    } finally {
      setBusy(false);
    }
  }

  return (
    <section aria-labelledby="telegram-title" className="space-y-3 border-t border-slate-200 pt-4">
      <h3 id="telegram-title" className="text-sm font-semibold text-slate-800">
        Telegram
      </h3>
      {unavailable ? (
        <p className="text-sm text-slate-600">Telegram is not enabled on this server.</p>
      ) : (
        <>
          {status === null ? (
            !error && <p className="text-sm text-slate-500">Loading…</p>
          ) : status.linked ? (
            <div className="flex items-center justify-between gap-3 rounded bg-slate-50 px-3 py-2 text-sm">
              <span>
                {status.username ? `@${status.username}` : "Telegram account"} ·{" "}
                {status.workspace ? `answering from ${status.workspace.name}` : "no workspace selected"}
              </span>
              <button
                type="button"
                onClick={disconnect}
                disabled={busy}
                className="rounded border border-slate-300 px-2 py-1 text-xs text-red-700 hover:bg-red-50 disabled:opacity-50"
              >
                Disconnect
              </button>
            </div>
          ) : (
            <div className="space-y-2">
              <p className="text-sm text-slate-600">Ask your workspaces from Telegram in a private chat with the bot.</p>
              <button type="button" onClick={connect} disabled={busy} className={`${BUTTON} disabled:opacity-50`}>
                Connect Telegram
              </button>
              {blockedUrl && (
                <p className="text-sm text-slate-600">
                  Your browser blocked the new tab.{" "}
                  <a href={blockedUrl} target="_blank" rel="noopener noreferrer" className="text-blue-700 underline">
                    Open Telegram
                  </a>
                </p>
              )}
              {expiryNote && <p className="text-sm text-slate-500">The link expires in 10 minutes.</p>}
            </div>
          )}
          {error && (
            <p role="alert" className="text-sm text-red-700">
              {error}
            </p>
          )}
        </>
      )}
    </section>
  );
}
