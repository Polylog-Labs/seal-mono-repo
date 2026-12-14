/** Allow a full aggregation attempt plus five minutes to submit, settle and poll.
 * The app fork uses the relayer default. Qualification can request a longer attempt.
 * This only limits the test observer and never changes a slot's deadline.
 */
export function settlementWaitMs(aggregateTimeoutSeconds = 1_800): number {
  return (Math.max(1_800, aggregateTimeoutSeconds) + 300) * 1_000;
}
