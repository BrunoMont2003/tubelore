import { describe, expect, it } from "vitest";
import { formatRelative } from "../src/lib/time";

const NOW = new Date("2026-12-18T12:00:00.000Z");
const at = (ms: number) => new Date(NOW.getTime() + ms).toISOString();
const MIN = 60_000;
const HOUR = 60 * MIN;
const DAY = 24 * HOUR;

describe("formatRelative", () => {
  it.each([
    [-10_000, "just now"],
    [10_000, "just now"],
    [-5 * MIN, "5 minutes ago"],
    [-MIN, "1 minute ago"],
    [-59 * MIN, "59 minutes ago"],
    [-HOUR, "1 hour ago"],
    [-23 * HOUR, "23 hours ago"],
    [23 * HOUR, "in 23 hours"],
    [5 * MIN, "in 5 minutes"],
    [-DAY, "1 day ago"],
    [-3 * DAY, "3 days ago"],
    [2 * DAY, "in 2 days"],
  ])("%s ms -> %s", (offset, out) => expect(formatRelative(at(offset), NOW)).toBe(out));
});
