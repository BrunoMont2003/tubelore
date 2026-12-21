import { useRef, type FormEvent, type KeyboardEvent } from "react";

const SEG = "rounded-[7px] px-3 py-1.5 text-[13px] text-ink-2";
const SEG_ON = "bg-surface font-semibold text-ink shadow-sm";

/** Question box with the Quick/Deep control. Enter sends, Shift+Enter adds a line. */
export function Composer({
  value,
  onChange,
  onSubmit,
  deep,
  onDeepChange,
  disabled,
  sending,
  hint,
  placeholder = "Ask about the indexed videos…",
}: {
  value: string;
  onChange: (v: string) => void;
  onSubmit: (e: FormEvent) => void;
  deep: boolean;
  onDeepChange: (deep: boolean) => void;
  disabled: boolean;
  sending: boolean;
  hint: string | null;
  placeholder?: string;
}) {
  const form = useRef<HTMLFormElement>(null);

  function submitOnEnter(ev: KeyboardEvent<HTMLTextAreaElement>) {
    if (ev.key !== "Enter" || ev.shiftKey || ev.nativeEvent.isComposing) return;
    ev.preventDefault();
    form.current?.requestSubmit();
  }

  return (
    <form
      ref={form}
      onSubmit={onSubmit}
      className="mx-auto w-full max-w-[680px] rounded-2xl border border-line-strong bg-surface px-3 pb-2.5 pt-3 shadow-composer focus-within:border-accent focus-within:ring-2 focus-within:ring-accent-soft"
    >
      <textarea
        aria-label="Question"
        rows={2}
        value={value}
        onChange={(ev) => onChange(ev.target.value)}
        onKeyDown={submitOnEnter}
        maxLength={4000}
        placeholder={placeholder}
        disabled={disabled}
        className="block min-h-12 w-full resize-none bg-transparent px-1 text-base leading-normal outline-none disabled:opacity-60"
      />
      <div className="flex flex-wrap items-center gap-x-3 gap-y-1">
        <div role="group" aria-label="Answer mode" className="inline-flex rounded-[10px] border border-line bg-paper-2 p-[3px]">
            <button type="button" aria-pressed={!deep} onClick={() => onDeepChange(false)} className={`${SEG} ${!deep ? SEG_ON : ""}`}>
              Quick
            </button>
            <button type="button" aria-pressed={deep} onClick={() => onDeepChange(!deep)} className={`${SEG} ${deep ? SEG_ON : ""}`}>
              Deep
            </button>
        </div>
        {/* Below sm the hint drops to its own line so the mode control and Send share one row. */}
        {hint && <p className="order-last w-full text-[12.5px] text-muted sm:order-none sm:w-auto">{hint}</p>}
        <button
          type="submit"
          disabled={sending || !value.trim() || disabled}
          className="ml-auto inline-flex items-center gap-2 rounded-[10px] bg-accent px-4 py-2 font-semibold text-accent-ink disabled:opacity-50"
        >
          Send <span aria-hidden="true">↵</span>
        </button>
      </div>
    </form>
  );
}
