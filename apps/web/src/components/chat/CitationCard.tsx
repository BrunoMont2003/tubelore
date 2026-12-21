import { formatTimestamp, videoMeta, type VideoGroup } from "../../lib/format";

const LINK = { target: "_blank", rel: "noopener noreferrer" } as const;

const AVATAR_BG = ["bg-channel-1", "bg-channel-2", "bg-channel-3", "bg-channel-4"] as const;

function Avatar({ group }: { group: VideoGroup }) {
  const tone = group.channelIndex === null ? "bg-ink-2" : AVATAR_BG[group.channelIndex % AVATAR_BG.length];
  const initial = [...(group.channel ?? group.title).trim()][0]?.toUpperCase() ?? "?";
  return (
    <span
      aria-hidden="true"
      className={`grid size-[30px] flex-none place-items-center rounded-full font-sans text-xs font-semibold leading-none text-accent-ink ${tone}`}
    >
      {initial}
    </span>
  );
}

/** Evidence-column card: one video with its channel and a row per quote. */
export function VideoEvidenceCard({ group, active }: { group: VideoGroup; active: number | null }) {
  return (
    <section aria-label={group.title} className="overflow-hidden rounded-xl border border-line bg-paper">
      <header className="grid grid-cols-[30px_1fr] gap-2.5 px-3.5 pb-2 pt-3">
        <Avatar group={group} />
        <div className="min-w-0">
          <h3 className="text-[14.5px] font-semibold leading-snug">{group.title}</h3>
          <p className="mt-0.5 text-[12.5px] text-muted">{videoMeta(group)}</p>
        </div>
      </header>
      <ol className="grid gap-0.5 px-2 pb-2">
        {group.citations.map((c) => (
          <li
            key={c.n}
            data-active={active === c.n ? "true" : undefined}
            className={`grid grid-cols-[26px_1fr_auto] items-start gap-2 rounded-lg px-1.5 py-2 transition-colors ${
              active === c.n ? "bg-accent-soft shadow-[inset_2px_0_0_var(--color-accent)]" : ""
            }`}
          >
            <span className="grid size-[22px] place-items-center rounded-md bg-accent-soft text-[11.5px] font-semibold leading-none text-accent">
              {c.n}
            </span>
            <blockquote className="font-serif text-[14.5px] italic leading-normal text-ink-2">“{c.quote}”</blockquote>
            <a
              href={c.url}
              {...LINK}
              aria-label={`Watch from ${formatTimestamp(c.start_s)}`}
              className="whitespace-nowrap rounded-md border border-line bg-surface px-[7px] py-[3px] font-mono text-xs font-semibold text-accent hover:border-accent"
            >
              {formatTimestamp(c.start_s)}
            </a>
          </li>
        ))}
      </ol>
    </section>
  );
}

/** Compact card for the horizontal row under an answer on small screens: one video, its timestamp chips. */
export function VideoChipCard({ group }: { group: VideoGroup }) {
  return (
    <li className="grid w-[300px] flex-none gap-1.5 rounded-xl border border-line bg-surface px-3 py-2.5 text-[13px]">
      <a href={group.citations[0]!.url} {...LINK} className="font-semibold text-ink hover:underline">
        {group.title}
      </a>
      <span className="text-xs text-muted">{videoMeta(group, false)}</span>
      <span className="flex flex-wrap gap-1.5">
        {group.citations.map((c) => (
          <a
            key={c.n}
            href={c.url}
            {...LINK}
            title={`“${c.quote}”`}
            className="rounded-md border border-line bg-paper px-[7px] py-[3px] font-mono text-xs font-semibold text-accent hover:border-accent"
          >
            {c.n} · {formatTimestamp(c.start_s)}
          </a>
        ))}
      </span>
    </li>
  );
}
