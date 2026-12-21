import type { Usage } from "../../lib/types";
import { usageLabel } from "./usage";

export function UsageMeter({ usage, onOwnKey }: { usage: Usage | null; onOwnKey: () => void }) {
  if (!usage) return null;
  const left = Math.max(usage.limit - usage.used, 0);
  return (
    <div className="rounded-[10px] border border-line bg-surface p-3">
      <p className="mb-2 whitespace-nowrap text-[13px] text-ink-2">{usageLabel(usage)}</p>
      {!usage.byok && (
        <div
          role="progressbar"
          aria-label="Free questions left"
          aria-valuemin={0}
          aria-valuemax={usage.limit}
          aria-valuenow={left}
          className="h-1.5 overflow-hidden rounded-full bg-line"
        >
          <div className="h-full rounded-full bg-accent" style={{ width: `${usage.limit ? (left / usage.limit) * 100 : 0}%` }} />
        </div>
      )}
      <button type="button" onClick={onOwnKey} className="mt-2 text-[13px] text-accent underline-offset-2 hover:underline">
        {usage.byok ? "Manage your API key" : "Use your own API key"}
      </button>
    </div>
  );
}
