import { useSyncExternalStore } from "react";

/** Tracks a CSS media query; `fallback` applies where `matchMedia` does not exist (tests, SSR). */
export function useMediaQuery(query: string, fallback: boolean): boolean {
  return useSyncExternalStore(
    (notify) => {
      const mql = window.matchMedia?.(query);
      mql?.addEventListener("change", notify);
      return () => mql?.removeEventListener("change", notify);
    },
    () => window.matchMedia?.(query).matches ?? fallback,
    () => fallback,
  );
}

/** The three-column layout starts at Tailwind's `lg` breakpoint. */
export function useIsDesktop(): boolean {
  return useMediaQuery("(min-width: 1024px)", true);
}
