import { Contract, Interface, type Provider, type Log } from "ethers";
import { POOL_MARGIN, PUBLIC_MARGIN } from "@seal-pool/sdk/stark";
import { marginPair } from "../../../shared/margin-markets.ts";
import { openingPages, type OpeningHistory } from "./openings.ts";
import type { MarginMarket, MarginPosition } from "./quotes.ts";
import { tokenUsd } from "./valuation.ts";

const events = new Interface([
  "event Transfer(address indexed from,address indexed to,uint256 amount)",
  "event ProtocolFeeAccrued(address indexed token,uint256 amount)",
]);
const same = (a: string, b: string) => a.toLowerCase() === b.toLowerCase();
const byHistory = new WeakMap<OpeningHistory, Map<string, bigint>>();

/** Both adapters transfer the exact margin to the clone. Overpayments come
 * back from that clone, and a partial exit sends back the gross proceeds.
 * Ignore swap, flash-loan, sponsor, approval and pool accounting transfers. */
export function actionFunding(
  market: MarginMarket,
  position: MarginPosition,
  receipt: { logs: readonly Pick<Log, "topics" | "address" | "data">[] },
  nonce: bigint,
) {
  const { account, funding, deployment } = position;
  const pair = marginPair(market.network, position.side, position.instrument);
  const wallet = funding === "wallet";
  const adapter = wallet ? deployment.walletAdapter : deployment.poolAdapter;
  const abi = wallet ? PUBLIC_MARGIN : POOL_MARGIN;
  const executed = abi.getEvent(wallet ? "MarginExecuted" : "Executed")!;
  const transfer = events.getEvent("Transfer")!;
  const accrued = events.getEvent("ProtocolFeeAccrued")!;
  let fee = 0n;
  const flows = new Map<string, bigint>();
  for (const log of receipt.logs) {
    const topic = log.topics[0];
    const token = log.address.toLowerCase();
    if (topic === transfer.topicHash) {
      const [from, to, value] = events.decodeEventLog(
        transfer,
        log.data,
        log.topics,
      );
      const net = flows.get(token) ?? 0n;
      if (same(from, adapter) && same(to, account))
        flows.set(token, net + BigInt(value));
      if (same(from, account) && same(to, adapter))
        flows.set(token, net - BigInt(value));
    }
    if (!same(log.address, adapter)) continue;
    if (topic === accrued.topicHash) {
      const [token, amount] = events.decodeEventLog(
        accrued,
        log.data,
        log.topics,
      );
      if (same(token, market.reserves[pair.collateral].address))
        fee += BigInt(amount);
    }
    if (topic !== executed.topicHash) continue;
    const [target, op, sequence] = abi.decodeEventLog(
      executed,
      log.data,
      log.topics,
    );
    if (same(target, account) && sequence === nonce) {
      const symbol = op === 2n || op === 7n ? pair.debt : pair.collateral;
      const reserve = market.reserves[symbol];
      const flow = flows.get(reserve.address.toLowerCase());
      if (flow === undefined || flows.size !== 1) break;
      if ([0n, 1n, 2n, 7n].includes(op) && flow >= 0n && !fee)
        return { reserve, amount: flow };
      if ([3n, 4n, 8n].includes(op) && flow + fee <= 0n)
        return { reserve, amount: flow + fee };
      break;
    }
    // A batch can contain more than one action. Each event ends its own transfers.
    flows.clear();
    fee = 0n;
  }
  throw new Error("Missing margin cash flow.");
}

async function actionPrice(
  rpc: Provider,
  aave: string,
  token: string,
  blockTag: number,
) {
  const at = { blockTag };
  const pool = new Contract(
    aave,
    ["function ADDRESSES_PROVIDER() view returns(address)"],
    rpc,
  );
  const addresses = new Contract(
    await pool.ADDRESSES_PROVIDER(at),
    ["function getPriceOracle() view returns(address)"],
    rpc,
  );
  const oracle = new Contract(
    await addresses.getPriceOracle(at),
    ["function getAssetPrice(address) view returns(uint256)"],
    rpc,
  );
  return BigInt(await oracle.getAssetPrice(token, at));
}

/** Value cash flows when they happened. No local trade journal is required.
 * A missing receipt, historical price or nonce makes only P&L unavailable. */
export async function netFundingUsd(
  rpc: Provider,
  chainId: bigint,
  market: MarginMarket,
  position: MarginPosition,
  block: number,
  history: OpeningHistory,
  signal?: AbortSignal,
): Promise<bigint | undefined> {
  const { opening, account, deployment, funding } = position;
  if (!opening || !position.nonce) return;
  const cache = byHistory.get(history) ?? new Map<string, bigint>();
  byHistory.set(history, cache);
  let sequence = 0n;
  let total = 0n;
  async function contribution(
    {
      blockNumber,
      blockHash,
      transactionHash,
    }: NonNullable<MarginPosition["opening"]>,
    nonce: bigint,
  ) {
    signal?.throwIfAborted();
    const key = [chainId, account, blockHash, transactionHash, nonce].join("/");
    let usd = cache.get(key);
    if (usd === undefined) {
      const receipt = await rpc.getTransactionReceipt(transactionHash);
      if (
        !receipt ||
        receipt.status !== 1 ||
        receipt.blockHash !== blockHash ||
        receipt.blockNumber !== blockNumber
      )
        throw new Error("Missing margin receipt.");
      const { amount, reserve } = actionFunding(
        market,
        position,
        receipt,
        nonce,
      );
      signal?.throwIfAborted();
      const price = await actionPrice(
        rpc,
        market.network.aave,
        reserve.address,
        blockNumber,
      );
      usd = tokenUsd(amount, reserve, price);
      if (cache.size < 4096) cache.set(key, usd);
    }
    return usd;
  }
  if (position.nonce === 1n) {
    // All app openings execute in the creation transaction.
    return contribution(opening, 0n);
  } else {
    const wallet = funding === "wallet";
    const address = wallet ? deployment.walletAdapter : deployment.poolAdapter;
    const abi = wallet ? PUBLIC_MARGIN : POOL_MARGIN;
    const topics = abi.encodeFilterTopics(
      wallet ? "MarginExecuted" : "Executed",
      [account],
    );
    for await (const logs of openingPages(
      rpc,
      { address, topics },
      opening.blockNumber,
      block,
      { chainId, history, signal },
    )) {
      // Fetch several past executions together, keeping each tied to its
      // own nonce and leaving room for ongoing balance and market reads.
      for (let i = 0; i < logs.length; i += 3) {
        const values = await Promise.all(
          logs
            .slice(i, i + 3)
            .map((log, index) => contribution(log, sequence + BigInt(index))),
        );
        for (const value of values) total += value;
        sequence += BigInt(values.length);
      }
    }
  }
  if (sequence === position.nonce) return total;
}
