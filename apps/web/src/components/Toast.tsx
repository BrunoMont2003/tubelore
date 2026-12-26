export interface ToastMessage {
  kind: "error" | "info";
  text: string;
}

/** Floating result of a management action; errors are announced as alerts, confirmations as status. */
export function Toast({ toast, onDismiss }: { toast: ToastMessage; onDismiss: () => void }) {
  const error = toast.kind === "error";
  return (
    <div
      role={error ? "alert" : "status"}
      className={`fixed bottom-4 left-1/2 z-50 flex w-[min(92vw,420px)] -translate-x-1/2 items-start justify-between gap-3 rounded-xl border p-3 text-sm shadow-composer ${
        error ? "border-danger bg-danger-soft text-danger" : "border-line-strong bg-surface text-ink"
      }`}
    >
      <span>{toast.text}</span>
      <button type="button" onClick={onDismiss} className="flex-none rounded-[8px] border border-current px-2 py-0.5 text-xs">
        Dismiss
      </button>
    </div>
  );
}
