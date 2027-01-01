import { Contract, type EventFilter, type Log, type Provider } from "ethers";
import { logRanges } from "@seal-pool/sdk/stark";

/** Every opening on the wallet adapter increments the controller's revision.
 * A SEAL position has its own controller, so this shortcut is wallet-only. */
export async function unusedController(
  rpc: Provider,
  adapter: string,
  controller: string,
  blockTag: number,
) {
  const contract = new Contract(
    adapter,
    ["function controllerRevision(address) view returns (uint256)"],
    rpc,
  );
  try {
    return (await contract.controllerRevision(controller, { blockTag })) === 0n;
  } catch {
    // Older adapters or an unavailable getter still need full discovery.
    return false;
  }
}

/** Only public opening events are reused, for the lifetime of this desk.
 * Ownership, collateral, debt and health are checked again on every refresh. */
export type OpeningHistory = Map<
  string,
  { through: number; hash: string; logs: Log[] }
>;

// Learn the provider's page limit once before issuing concurrent requests.
// Leave space in the RPC queue for balances, pricing and the other adapter.
async function* openingLogs(
  rpc: Provider,
  filter: EventFilter,
  from: number,
  through: number,
  chainId: bigint,
  signal?: AbortSignal,
) {
  // The Ethereum gateway rejects larger requests, triggering failover and
  // another round of chain checks before it reports its 1,500-block limit.
  const end = chainId === 1n ? Math.min(through, from + 1_500 - 1) : through;
  // The Ethereum archive throttles batches of eth_getLogs. Base can read
  // several 50k-block pages together without occupying all eight RPC slots.
  const concurrency = chainId === 8453n ? 3 : 1;
  const first = await logRanges(rpc, filter, from, end).next();
  if (first.done) return;
  yield first.value.logs;
  let span = first.value.through - from + 1;
  async function read(start: number, end: number) {
    const logs: Log[] = [];
    for await (const page of logRanges(rpc, filter, start, end)) {
      signal?.throwIfAborted();
      if (page.through < end)
        span = Math.min(span, page.through - page.from + 1);
      for (const log of page.logs) logs.push(log);
    }
    return logs;
  }
  let start = first.value.through + 1;
  while (start <= through) {
    signal?.throwIfAborted();
    const batch = [];
    while (batch.length < concurrency && start <= through) {
      const end = Math.min(start + span - 1, through);
      batch.push(read(start, end));
      start = end + 1;
    }
    yield* await Promise.all(batch);
  }
}

export async function* openingPages(
  rpc: Provider,
  filter: EventFilter,
  from: number,
  through: number,
  {
    chainId,
    signal,
    history,
  }: {
    chainId: bigint;
    signal?: AbortSignal;
    history?: OpeningHistory;
  },
) {
  signal?.throwIfAborted();
  const key = JSON.stringify([
    String(chainId),
    filter.address,
    filter.topics,
    from,
  ]);
  const saved = history?.get(key);
  const hashAt = async (block: number) =>
    (await rpc.getBlock(block).catch(() => null))?.hash;
  const [head, previous] = await Promise.all([
    history ? hashAt(through) : undefined,
    saved && saved.through <= through ? hashAt(saved.through) : undefined,
  ]);
  signal?.throwIfAborted();
  // A reorg, rollback or missing header invalidates the entire prefix.
  const valid = saved && previous === saved.hash;
  let logs = head ? (valid ? saved.logs.slice() : []) : undefined;
  const start = valid ? saved.through + 1 : from;
  if (valid) yield saved.logs;
  signal?.throwIfAborted();
  for await (const page of openingLogs(
    rpc,
    filter,
    start,
    through,
    chainId,
    signal,
  )) {
    signal?.throwIfAborted();
    // Bound the in-memory copy, never the number of openings inspected.
    if (logs && logs.length + page.length > 4096) logs = undefined;
    if (logs) for (const log of page) logs.push(log);
    yield page;
    signal?.throwIfAborted();
  }
  if (history && head && start <= through) {
    const confirmed = await hashAt(through);
    signal?.throwIfAborted();
    if (confirmed && head !== confirmed)
      throw new Error("Margin history changed during refresh.");
    if (confirmed && logs) history.set(key, { through, hash: head, logs });
  }
}
