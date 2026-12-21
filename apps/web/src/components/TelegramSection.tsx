import { useCallback, useEffect, useState } from "react";
import { getTelegram, linkTelegram, TelegramUnavailableError, UnauthorizedError, unlinkTelegram } from "../lib/api";
import { openBlankTab } from "../lib/navigate";
import type { TelegramStatus } from "../lib/types";

const BUTTON = "rounded-[10px] border border-line-strong bg-surface px-3 py-1.5 text-sm text-ink-2 hover:bg-paper-hover";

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
    <section aria-labelledby="telegram-title" className="space-y-3 border-t border-line pt-4">
      <h3 id="telegram-title" className="font-serif text-base font-semibold text-ink">
        Telegram
      </h3>
      {unavailable ? (
        <p className="text-sm text-ink-2">Telegram is not enabled on this server.</p>
      ) : (
        <>
          {status === null ? (
            !error && <p className="text-sm text-muted">Loading…</p>
          ) : status.linked ? (
            <div className="flex items-center justify-between gap-3 rounded-[10px] border border-line bg-paper-2 px-3 py-2 text-sm text-ink">
              <span>
                {status.username ? `@${status.username}` : "Telegram account"} ·{" "}
                {status.workspace ? `answering from ${status.workspace.name}` : "no workspace selected"}
              </span>
              <button
                type="button"
                onClick={disconnect}
                disabled={busy}
                className="rounded-[8px] border border-danger bg-surface px-2 py-1 text-xs text-danger hover:bg-danger-soft disabled:opacity-50"
              >
                Disconnect
              </button>
            </div>
          ) : (
            <div className="space-y-2">
              <p className="text-sm text-ink-2">Ask your workspaces from Telegram in a private chat with the bot.</p>
              <button type="button" onClick={connect} disabled={busy} className={`${BUTTON} disabled:opacity-50`}>
                Connect Telegram
              </button>
              {blockedUrl && (
                <p className="text-sm text-ink-2">
                  Your browser blocked the new tab.{" "}
                  <a href={blockedUrl} target="_blank" rel="noopener noreferrer" className="text-accent underline">
                    Open Telegram
                  </a>
                </p>
              )}
              {expiryNote && <p className="text-sm text-muted">The link expires in 10 minutes.</p>}
            </div>
          )}
          {error && (
            <p role="alert" className="text-sm text-danger">
              {error}
            </p>
          )}
        </>
      )}
    </section>
  );
}
