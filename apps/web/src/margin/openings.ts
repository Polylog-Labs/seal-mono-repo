import {
  Contract,
  keccak256,
  type EventFilter,
  type Log,
  type Provider,
} from "ethers";
import { LOG_SPAN, logRanges, POOL_MARGIN } from "@seal-pool/sdk/stark";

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

const cacheLimit = 4096;
// Larger Ethereum queries trigger failover before the gateway reports its limit.
const pageLimit = (chainId: bigint) => (chainId === 1n ? 1_500 : LOG_SPAN);

/** SealPoolMarginAdapter starts at nonce 1 (EIP-161), creates its implementation
 * in the constructor, then creates exactly one clone per PositionOpened. This
 * counts the entire public adapter, never a particular controller or wallet. */
async function poolOpeningCount(
  rpc: Provider,
  filter: EventFilter,
  codeHash: string,
  block: number,
) {
  const { address: adapter, topics } = filter;
  if (
    typeof adapter !== "string" ||
    topics?.length !== 1 ||
    topics[0] !== POOL_MARGIN.getEvent("PositionOpened")!.topicHash
  )
    return;
  try {
    const [code, nonce] = await Promise.all([
      rpc.getCode(adapter, block),
      rpc.getTransactionCount(adapter, block),
    ]);
    if (
      Number.isSafeInteger(nonce) &&
      nonce >= 2 &&
      nonce - 2 <= cacheLimit &&
      code !== "0x" &&
      keccak256(code) === codeHash
    )
      return nonce - 2;
  } catch {
    // Providers without contract nonces can still serve the entire log range.
  }
}

// Learn the provider's page limit once before issuing concurrent requests.
// Leave space in the RPC queue for balances, pricing and the other adapter.
async function* openingLogs(
  rpc: Provider,
  filter: EventFilter,
  from: number,
  through: number,
  chainId: bigint,
  count: number | undefined,
  signal?: AbortSignal,
) {
  if (count === 0) return;
  const newestFirst = count !== undefined;
  const limit = pageLimit(chainId);
  // The Ethereum archive throttles batches of eth_getLogs. Base can read
  // several 50k-block pages together without occupying all eight RPC slots.
  const concurrency = chainId === 8453n ? 3 : 1;
  const first = await logRanges(
    rpc,
    filter,
    newestFirst ? Math.max(from, through - limit + 1) : from,
    newestFirst ? through : Math.min(through, from + limit - 1),
    newestFirst ? "backward" : "forward",
  ).next();
  if (first.done) return;
  yield first.value.logs;
  let span = first.value.through - first.value.from + 1;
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
  if (newestFirst) through = first.value.from - 1;
  else from = first.value.through + 1;
  while (from <= through) {
    signal?.throwIfAborted();
    const batch = [];
    while (batch.length < concurrency && from <= through) {
      const start = newestFirst ? Math.max(from, through - span + 1) : from;
      const end = newestFirst ? through : Math.min(from + span - 1, through);
      batch.push(read(start, end));
      if (newestFirst) through = start - 1;
      else from = end + 1;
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
    poolAdapterHash,
  }: {
    chainId: bigint;
    signal?: AbortSignal;
    history?: OpeningHistory;
    /** Only for unfiltered SealPoolMarginAdapter PositionOpened events. */
    poolAdapterHash?: string;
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
  const [head, previous, count] = await Promise.all([
    history ? hashAt(through) : undefined,
    saved && saved.through <= through ? hashAt(saved.through) : undefined,
    history && !saved && poolAdapterHash && through - from >= pageLimit(chainId)
      ? poolOpeningCount(rpc, filter, poolAdapterHash, through)
      : undefined,
  ]);
  signal?.throwIfAborted();
  // A reorg, rollback or missing header invalidates the entire prefix.
  const valid = saved && previous === saved.hash;
  let logs = head ? (valid ? saved.logs.slice() : []) : undefined;
  const start = valid ? saved.through + 1 : from;
  if (valid) yield saved.logs;
  signal?.throwIfAborted();
  // Only a cold, complete pool scan may stop early. Wallet filters and P&L
  // histories always retain their chronological order and full coverage.
  const expected = head ? count : undefined;
  const accounts = expected !== undefined ? new Set<string>() : undefined;
  for await (const page of openingLogs(
    rpc,
    filter,
    start,
    through,
    chainId,
    expected,
    signal,
  )) {
    signal?.throwIfAborted();
    // Bound the in-memory copy, never the number of openings inspected.
    if (logs && logs.length + page.length > cacheLimit) logs = undefined;
    for (const log of page) {
      if (accounts) {
        const account = log.topics[1]?.toLowerCase();
        if (!account || accounts.has(account) || accounts.size === expected)
          throw new Error("Inconsistent margin opening history.");
        accounts.add(account);
      }
      logs?.push(log);
    }
    yield page;
    signal?.throwIfAborted();
    if (accounts && accounts.size === expected) break;
  }
  if (accounts && accounts.size !== expected)
    throw new Error("Incomplete margin opening history.");
  if (history && head && start <= through) {
    const confirmed = await hashAt(through);
    signal?.throwIfAborted();
    if ((confirmed || accounts) && head !== confirmed)
      throw new Error("Margin history changed during refresh.");
    if (confirmed && logs) history.set(key, { through, hash: head, logs });
  }
}
