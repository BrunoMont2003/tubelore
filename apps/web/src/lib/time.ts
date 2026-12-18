const MINUTE = 60_000;
const HOUR = 60 * MINUTE;
const DAY = 24 * HOUR;

const plural = (n: number, unit: string) => `${n} ${unit}${n === 1 ? "" : "s"}`;

/** "5 minutes ago" / "in 23 hours"; `now` is injectable so callers and tests control the clock. */
export function formatRelative(iso: string, now: Date = new Date()): string {
  const diff = new Date(iso).getTime() - now.getTime();
  const abs = Math.abs(diff);
  if (abs < MINUTE) return "just now";
  const amount =
    abs < HOUR ? plural(Math.floor(abs / MINUTE), "minute") :
    abs < DAY ? plural(Math.floor(abs / HOUR), "hour") :
    plural(Math.floor(abs / DAY), "day");
  return diff < 0 ? `${amount} ago` : `in ${amount}`;
}
