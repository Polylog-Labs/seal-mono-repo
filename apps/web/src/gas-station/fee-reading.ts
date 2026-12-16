export const MAX_READING_AGE_MS = 5 * 60_000;

/** A failed poll may use the last block briefly, but cannot renew its age. */
export type Reading<T> =
  | { state: "loading" }
  | { state: "ok"; value: T; receivedAt: number; cached?: boolean }
  | { state: "unavailable"; reason: string };

export function afterMiss<T>(
  previous: Reading<T>,
  reason: string,
  now: number,
): Reading<T> {
  if (
    previous.state === "ok" &&
    previous.receivedAt <= now &&
    now - previous.receivedAt < MAX_READING_AGE_MS
  ) {
    return { ...previous, cached: true };
  }
  return { state: "unavailable", reason };
}
