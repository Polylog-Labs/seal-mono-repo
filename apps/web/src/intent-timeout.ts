/** User-authorized execution lifetime, shared by proofs and signed actions. */
export const DEFAULT_INTENT_TIMEOUT_MINUTES = 30;
export const NO_TIMEOUT_DEADLINE = 9007199254740991n;
/** One year. Zero means no timeout. */
export const MAX_INTENT_TIMEOUT_MINUTES = 525600;
const KEY = "seal.intent-timeout-minutes";
export function intentTimeoutMinutes(): number {
  try {
    const saved = localStorage.getItem(KEY);
    const value =
      saved === null ? DEFAULT_INTENT_TIMEOUT_MINUTES : Number(saved);
    if (
      Number.isInteger(value) &&
      value >= 0 &&
      value <= MAX_INTENT_TIMEOUT_MINUTES
    )
      return value;
  } catch {
    /* Storage is optional. */
  }
  return DEFAULT_INTENT_TIMEOUT_MINUTES;
}
export function setIntentTimeoutMinutes(value: number) {
  if (
    !Number.isInteger(value) ||
    value < 0 ||
    value > MAX_INTENT_TIMEOUT_MINUTES
  )
    throw new Error("Enter a whole number of minutes between 0 and 525600.");
  localStorage.setItem(KEY, String(value));
}
export const intentTimeoutSeconds = () => intentTimeoutMinutes() * 60;
/** Relayed actions expire after ten minutes, or sooner if the user chose a shorter limit: a relayer
 * that sits on one must not hold it open for long, and a relayed action never goes without one. */
export const DEFAULT_RELAYED_TIMEOUT_MINUTES = 10;
/** The longest any relayer keeps a request open; it refuses a quote asked for longer. */
export const MAX_RELAYED_TIMEOUT_SECONDS = 600;
/** `seconds`, no longer than a relayer accepts. */
export const relayedLifetime = (seconds: number) =>
  Math.min(seconds, MAX_RELAYED_TIMEOUT_SECONDS);
/** The user's saved limit, or undefined when they never chose one. */
export function savedIntentTimeoutMinutes(): number | undefined {
  try {
    if (localStorage.getItem(KEY) === null) return undefined;
  } catch {
    return undefined;
  }
  return intentTimeoutMinutes();
}
export const relayedTimeoutSeconds = () =>
  relayedLifetime(
    (savedIntentTimeoutMinutes() || DEFAULT_RELAYED_TIMEOUT_MINUTES) * 60,
  );
/** Loop debt quotes have a finite lifetime; leave five minutes for head/clock lag. */
export const loopIntentTimeoutSeconds = () =>
  Math.min(intentTimeoutSeconds() || 3300, 3300);
/**
 * The grid a deadline is rounded to: a minute for lifetimes up to ten minutes, five up to an hour,
 * fifteen up to a day, an hour beyond. A deadline to the second shows when its action was made
 * and, with an unusual lifetime, who made it; on the grid it is one of many alike.
 */
export function deadlineBucketSeconds(lifetimeSeconds: number): number {
  if (lifetimeSeconds <= 600) return 60;
  if (lifetimeSeconds <= 3600) return 300;
  if (lifetimeSeconds <= 86400) return 900;
  return 3600;
}
/**
 * `chainTime + lifetimeSeconds` on the deadline grid: rounded down, so never later than the
 * person allowed, unless that would leave less than half the lifetime, when it is rounded up.
 */
export function bucketDeadline(
  chainTime: bigint | number,
  lifetimeSeconds: number | bigint,
): bigint {
  const start = BigInt(chainTime);
  const lifetime = BigInt(lifetimeSeconds);
  const bucket = BigInt(deadlineBucketSeconds(Number(lifetime)));
  const exact = start + lifetime;
  const down = (exact / bucket) * bucket;
  return down - start >= (lifetime + 1n) / 2n
    ? down
    : down === exact
      ? exact
      : down + bucket;
}
export function intentDeadline(chainTime: bigint | number): bigint {
  const seconds = intentTimeoutSeconds();
  return seconds === 0
    ? NO_TIMEOUT_DEADLINE
    : bucketDeadline(chainTime, seconds);
}
/** Zero is the circuit's actual no-expiration sentinel. */
export const intentProofExpiration = (deadline: bigint) =>
  deadline === NO_TIMEOUT_DEADLINE ? 0n : deadline;
