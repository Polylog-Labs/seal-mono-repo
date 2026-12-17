import { utcDay } from "./history";

export type Range = 7 | 30 | "all";

/** Fill quiet days with zero. For long histories combine adjacent days
 * into at most 30 equal-width buckets and keep their actual date bounds. */
export function dateBuckets(
  days: Iterable<number>,
  time: number,
  range: Range,
) {
  const last = utcDay(time);
  let first = last;
  if (range === "all") {
    for (const day of days) first = Math.min(first, day);
  } else first = last - range + 1;
  const width = Math.ceil((last - first + 1) / 30);
  const buckets = [];
  for (let start = first; start <= last; start += width) {
    const end = Math.min(start + width - 1, last);
    buckets.push({ start, end });
  }
  return buckets;
}
