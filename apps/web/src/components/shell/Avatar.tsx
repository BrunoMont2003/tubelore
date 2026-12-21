import type { User } from "../../lib/types";
import { initials } from "./usage";

export function Avatar({ user }: { user: User }) {
  return (
    <div
      aria-hidden="true"
      className="grid size-8 flex-none place-items-center rounded-full bg-accent text-[13px] font-semibold leading-none text-accent-ink"
    >
      {initials(user)}
    </div>
  );
}
