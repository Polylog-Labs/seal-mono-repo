import {
  DEPOSIT_ADAPTER,
  DEPOSIT_ADDRESS_FACTORY,
  RFQ_ADAPTER,
  logPages,
  positionHex,
  type PoolEvent,
  type PoolView,
} from "@seal-pool/sdk/stark";
import type { Log, Provider } from "ethers";
import { accountRpc } from "../rpc";
import { poolHistoryFor } from "../seal-wallet";
import type { Config, SealPoolDeployment } from "../types";

export interface Settlement {
  tx: string;
  block: number;
  index: number;
  tradeHash: string;
  makerNote: string;
  takerNote: string;
}

export interface Fee {
  block: number;
  position: string;
  amount: bigint;
  /** Payouts, sponsored deposits and sweeps pay tokens. Fee notes pay shares. */
  source: "public" | "note";
}

export interface History {
  view: PoolView;
  settlements: Settlement[];
  payouts: (Fee & { executor: string })[];
  days: Map<number, number>;
}

export const utcDay = (time: number) => Math.floor(time / 86_400);

/**
 * Read the day of every potential fee and fill before looking at the operator's files.
 * Reading headers just for matching notes would identify those transactions to the node.
 * Block times increase, so one UTC day at both ends dates a whole run of blocks.
 */
export async function blockDays(
  blocks: Iterable<number>,
  timestamp: (block: number) => Promise<number>,
) {
  const sorted = [...new Set(blocks)].sort((a, b) => a - b);
  const days = new Map<number, number>();
  async function read(index: number) {
    const block = sorted[index];
    const day = utcDay(await timestamp(block));
    days.set(block, day);
    return day;
  }
  async function fill(
    left: number,
    right: number,
    start: number,
    end: number,
    parallel: number,
  ) {
    if (right - left < 2) return;
    if (start === end) {
      for (let i = left + 1; i < right; i++) days.set(sorted[i], start);
      return;
    }
    const mid = Math.floor((left + right) / 2);
    const day = await read(mid);
    if (parallel === 1) {
      await fill(left, mid, start, day, 1);
      await fill(mid, right, day, end, 1);
    } else {
      await Promise.all([
        fill(left, mid, start, day, parallel / 2),
        fill(mid, right, day, end, parallel / 2),
      ]);
    }
  }
  const last = sorted.length - 1;
  if (last >= 0) {
    const start = await read(0);
    if (last > 0) await fill(0, last, start, await read(last), 4);
  }
  return days;
}

async function adapterLogs(
  rpc: Provider,
  addresses: (string | undefined)[],
  from: number,
  through: number,
  signal: AbortSignal,
) {
  const result: Log[] = [];
  // One public filter per page, even when the maker uses all three adapters.
  const address = addresses
    .filter((a): a is string => !!a)
    .map((a) => a.toLowerCase());
  if (!address.length) return result;
  for await (const page of logPages(rpc, { address }, from, through)) {
    signal.throwIfAborted();
    for (const log of page) {
      if (
        log.removed ||
        !address.includes(log.address.toLowerCase()) ||
        log.blockNumber < from ||
        log.blockNumber > through
      )
        throw new Error("Invalid adapter log");
      result.push(log);
    }
  }
  return result;
}

/** Match only events on the configured deployment. A sweep names the note
 * commitment, so its token comes from the pool's Deposit in the same transaction. */
export function operatorEvents(
  seal: SealPoolDeployment,
  logs: readonly PoolEvent[],
  adapters: readonly Pick<
    Log,
    "address" | "transactionHash" | "blockNumber" | "index" | "topics" | "data"
  >[],
) {
  const settlements: Settlement[] = [];
  const payouts: History["payouts"] = [];
  const deposits = new Map<string, string>();
  const pay = (
    block: number,
    executor: string,
    position: string,
    amount: bigint,
  ) => {
    if (amount > 0n)
      payouts.push({
        block,
        executor: executor.toLowerCase(),
        position,
        amount,
        source: "public",
      });
  };
  for (const log of logs) {
    if (log.event === "Payout")
      pay(log.block, log.relayer, log.positionId, BigInt(log.fee));
    if (log.event === "Deposit") deposits.set(log.tx + log.cm, log.positionId);
  }
  const seen = new Set<string>();
  for (const log of adapters) {
    const address = log.address.toLowerCase();
    const tx = log.transactionHash.toLowerCase();
    const block = log.blockNumber;
    const key = tx + ":" + log.index;
    if (seen.has(key)) continue;
    seen.add(key);
    if (address === seal.rfqAdapter?.toLowerCase()) {
      const event = RFQ_ADAPTER.parseLog(log);
      if (event?.name === "RfqSettled") {
        const { tradeHash, makerNote, takerNote } = event.args;
        settlements.push({
          tx,
          block,
          index: log.index,
          tradeHash,
          makerNote,
          takerNote,
        });
      }
    } else if (address === seal.depositAdapter?.toLowerCase()) {
      const event = DEPOSIT_ADAPTER.parseLog(log);
      if (event?.name === "SponsoredDeposit") {
        const { executor, position, fee } = event.args;
        pay(block, executor, positionHex(position), fee);
      }
    } else if (address === seal.depositAddressFactory?.toLowerCase()) {
      const event = DEPOSIT_ADDRESS_FACTORY.parseLog(log);
      if (event?.name === "Swept") {
        const { sweeper, cm, fee } = event.args;
        const position = deposits.get(tx + cm);
        if (!position) throw new Error("Missing sweep deposit");
        pay(block, sweeper, position, fee);
      } else if (event?.name === "Rescued") {
        const { token, fee, submitter } = event.args;
        const position = seal.positions.find(
          (p) => p.token.toLowerCase() === token.toLowerCase(),
        );
        if (position) pay(block, submitter, position.id, fee);
      }
    }
  }
  settlements.sort((a, b) => a.block - b.block || a.index - b.index);
  return { settlements, payouts };
}

/** Pool-wide reads only. No executor, trade, note or balance is a query parameter. */
export async function readHistory(
  config: Config,
  page: "maker" | "stats",
  signal: AbortSignal,
  previous?: History,
): Promise<History> {
  const seal = config.sealPool!;
  const rpc = accountRpc(config);
  const view = await poolHistoryFor(config).sync();
  signal.throwIfAborted();
  const { head } = view;
  // Reuse an earlier scan only while its entire prefix is still on this chain.
  const last = previous?.view.head;
  if (
    last &&
    (last.number > head.number ||
      (await rpc.getBlock(last.number))?.hash !== last.hash)
  )
    previous = undefined;
  const from = previous ? previous.view.head.number + 1 : seal.deploymentBlock;
  const logs = previous ? view.logs.filter((l) => l.block >= from) : view.logs;
  const addresses =
    page === "maker"
      ? [seal.rfqAdapter, seal.depositAdapter, seal.depositAddressFactory]
      : [seal.rfqAdapter];
  const adapters = await adapterLogs(rpc, addresses, from, head.number, signal);
  const events = operatorEvents(seal, page === "maker" ? logs : [], adapters);
  const blocks = logs
    .filter(
      (l) => l.event !== "PositionRegistered" && l.event !== "RootCommitted",
    )
    .map((l) => l.block);
  const days = await blockDays(
    [
      ...blocks,
      ...events.payouts.map((p) => p.block),
      ...events.settlements.map((s) => s.block),
    ],
    async (block) => {
      signal.throwIfAborted();
      const header = await rpc.getBlock(block);
      if (!header || header.number !== block) throw new Error("Missing block");
      return header.timestamp;
    },
  );
  if ((await rpc.getBlock(head.number))?.hash !== head.hash)
    throw new Error("Chain changed during sync");
  return previous
    ? {
        view,
        payouts: previous.payouts.concat(events.payouts),
        settlements: previous.settlements.concat(events.settlements),
        days: new Map([...previous.days, ...days]),
      }
    : { view, ...events, days };
}
