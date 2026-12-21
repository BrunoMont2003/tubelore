import type { SourceProgress } from "../../lib/types";

/** Full class names so Tailwind sees them; picked by source order. */
const COLORS = ["bg-channel-1", "bg-channel-2", "bg-channel-3", "bg-channel-4"];

export function channelName(s: SourceProgress): string {
  return s.title || s.youtube_ref;
}

function initial(name: string): string {
  return (name.match(/[\p{L}\p{N}]/u)?.[0] ?? "?").toUpperCase();
}

/** Initial on a channel hue (white on all four passes AA). */
export function ChannelAvatar({ source, index, size = "md" }: { source: SourceProgress; index: number; size?: "sm" | "md" }) {
  return (
    <span
      aria-hidden="true"
      className={`grid flex-none place-items-center rounded-full font-semibold leading-none text-accent-ink ${COLORS[index % COLORS.length]} ${
        size === "sm" ? "size-6 text-xs" : "size-9 text-sm"
      }`}
    >
      {initial(channelName(source))}
    </span>
  );
}
