import {
  Interface,
  isAddress,
  ZeroAddress,
  zeroPadValue,
  type Provider,
} from "ethers";
import { retryRpcLogHeadLag } from "@seal-pool/sdk/rpc-retry";
import { INTENT_ADAPTER_ABI } from "@seal-pool/sdk";
import type { Config } from "./types";

const adapterEvents = new Interface(INTENT_ADAPTER_ABI);
const filled = adapterEvents.getEvent("IntentFilled")!;
export const FILL_BLOCKS = 1000;

function address(value: unknown): string | undefined {
  return typeof value === "string" &&
    value.startsWith("0x") &&
    isAddress(value) &&
    value !== ZeroAddress
    ? value.toLowerCase()
    : undefined;
}

async function readRelayHealth(
  config: Pick<Config, "chainId" | "pool">,
  url: string,
  signal: AbortSignal,
) {
  const response = await fetch(url + "/relay/health", {
    signal: AbortSignal.any([signal, AbortSignal.timeout(8000)]),
    credentials: "omit",
    redirect: "error",
    referrerPolicy: "no-referrer",
    cache: "no-store",
  });
  if (!response.ok) throw new Error("Relayer health unavailable");
  const health = await response.json();
  if (
    String(health?.chainId) !== String(config.chainId) ||
    address(health.pool) !== config.pool.toLowerCase()
  )
    throw new Error("Different deployment");
  return health;
}

function gasBalance(value: unknown): string | undefined {
  return typeof value === "string" && /^\d{1,60}(\.\d{1,18})?$/.test(value)
    ? value
    : undefined;
}

/** Only the operational fields of the public health response belong on /relayer.
 * Private inventory always comes from the operator's account file. */
export async function operatorHealth(
  config: Pick<Config, "chainId" | "pool">,
  url: string,
  signal: AbortSignal,
) {
  const health = await readRelayHealth(config, url, signal);
  const executor = address(health.executor?.address);
  if (!executor) throw new Error("Missing executor");
  const solver = address(health.solver?.address);
  const quotes = health.maker?.openQuotes;
  return {
    executor,
    live: health.ok === true,
    paused: health.signingPaused === true,
    funding: health.executor.fundingRequired === true,
    gas: gasBalance(health.executor.balanceEth),
    solver: solver
      ? { address: solver, gas: gasBalance(health.solver.balanceEth) }
      : undefined,
    paper: health.maker?.paper === true,
    maker:
      typeof health.maker?.state === "string"
        ? String(health.maker.state)
        : undefined,
    quotes:
      Number.isSafeInteger(quotes) && quotes >= 0 ? Number(quotes) : undefined,
  };
}

export async function relayBookHealth(
  config: Config,
  url: string,
  signal: AbortSignal,
) {
  const health = await readRelayHealth(config, url, signal);
  const open = health.book?.open;
  const contract = address(health.solver?.contract);
  const filler = address(health.solver?.address);
  return {
    open: Number.isSafeInteger(open) && open >= 0 ? Number(open) : undefined,
    solver: contract && filler ? { contract, filler } : undefined,
  };
}

/** IntentFilled names the solver contract. Its permissionless fill method can be called by
 * multiple operators, so also match the mined transaction's sender to the advertised filler. */
export async function verifiedFills(
  rpc: Pick<Provider, "getBlock" | "getLogs" | "getTransactionReceipt">,
  adapter: string,
  deploymentBlock: number,
  solver: { contract: string; filler: string },
  signal: AbortSignal,
) {
  const head = await rpc.getBlock("finalized");
  if (!head?.hash || head.number < deploymentBlock)
    throw new Error("No finalized deployment block");
  const first = Math.max(deploymentBlock, head.number - FILL_BLOCKS + 1);
  signal.throwIfAborted();
  const logs = await retryRpcLogHeadLag("eth_getLogs", () =>
    rpc.getLogs({
      address: adapter,
      fromBlock: first,
      toBlock: head.number,
      topics: [filled.topicHash, null, zeroPadValue(solver.contract, 32)],
    }),
  );
  const transactions = new Map<string, string>();
  for (const log of logs) {
    if (log.removed || log.blockNumber < first || log.blockNumber > head.number)
      throw new Error("Log outside finalized range");
    transactions.set(log.transactionHash, log.blockHash);
  }
  const hashes = [...transactions.keys()];
  const evidence: { hash: string; count: number }[] = [];
  for (let i = 0; i < hashes.length; i += 4) {
    signal.throwIfAborted();
    const batch = await Promise.all(
      hashes.slice(i, i + 4).map(async (hash) => {
        const receipt = await rpc.getTransactionReceipt(hash);
        if (
          !receipt ||
          receipt.blockHash !== transactions.get(hash) ||
          receipt.status !== 1 ||
          receipt.hash !== hash
        )
          throw new Error("Fill receipt unavailable");
        if (receipt.from.toLowerCase() !== solver.filler.toLowerCase()) return;
        const ids = new Set<string>();
        for (const log of receipt.logs) {
          if (
            log.address.toLowerCase() !== adapter.toLowerCase() ||
            log.topics[0] !== filled.topicHash
          )
            continue;
          const event = adapterEvents.decodeEventLog(
            filled,
            log.data,
            log.topics,
          );
          if (event.solver.toLowerCase() === solver.contract.toLowerCase())
            ids.add(event.id);
        }
        if (ids.size) return { hash, count: ids.size };
        throw new Error("Receipt does not contain the expected fill");
      }),
    );
    for (const match of batch) if (match) evidence.push(match);
  }
  return {
    first,
    last: head.number,
    evidence,
    solver,
    count: evidence.reduce((n, tx) => n + tx.count, 0),
  };
}
