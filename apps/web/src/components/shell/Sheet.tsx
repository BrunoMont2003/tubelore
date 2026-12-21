import { useEffect, useRef, type ReactNode } from "react";

/** Bottom sheet dialog: closes on Escape, backdrop or Close, and gives focus back to what opened it. */
export function Sheet({ label, onClose, children }: { label: string; onClose: () => void; children: ReactNode }) {
  const closeRef = useRef<HTMLButtonElement>(null);
  const onCloseRef = useRef(onClose);
  onCloseRef.current = onClose;

  useEffect(() => {
    const opener = document.activeElement as HTMLElement | null;
    closeRef.current?.focus();
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape") onCloseRef.current();
    };
    document.addEventListener("keydown", onKey);
    return () => {
      document.removeEventListener("keydown", onKey);
      opener?.focus?.();
    };
  }, []);

  return (
    <div className="fixed inset-0 z-40">
      <div data-testid="sheet-backdrop" className="absolute inset-0 bg-ink/35" onClick={onClose} />
      <div
        role="dialog"
        aria-modal="true"
        aria-label={label}
        className="absolute inset-x-0 bottom-0 grid max-h-[85dvh] content-start gap-4 overflow-y-auto rounded-t-[22px] bg-paper px-4.5 pb-7 pt-2.5"
      >
        <div aria-hidden="true" className="h-[5px] w-10 justify-self-center rounded-full bg-line-dashed" />
        <button
          ref={closeRef}
          type="button"
          onClick={onClose}
          className="justify-self-end rounded-lg border border-line px-3 py-1 text-sm text-ink-2 hover:bg-paper-hover"
        >
          Close
        </button>
        {children}
      </div>
    </div>
  );
}
