import {
  decodePoolLog,
  SEAL_POOL,
  type PoolEvent as DecodedLog,
} from "@seal-pool/sdk/stark";
import { ZeroAddress, ZeroHash, type Log } from "ethers";
import { payoutDeferred } from "./deferred-payout";
import type { PoolEventKeys } from "./activity-detail";
import type { PoolEvent } from "./shield-guidance";
import type { SealPoolDeployment, TokenSymbol } from "./types";

export const SEAL_ACTIVITY_TOPICS = [
  "Deposit",
  "Transact",
  "Consolidate",
  "Payout",
  "PayoutDeferred",
].map((name) => SEAL_POOL.getEvent(name)!.topicHash);

/** One row per deposit or proof. Payouts and credits by an adapter belong to its proof. */
export function sealPoolActivity(
  logs: readonly Log[],
  deployment: SealPoolDeployment,
  timeOf: (block: number) => number,
) {
  const pool = deployment.pool.toLowerCase();
  const decoded = logs
    .filter((log) => log.address.toLowerCase() === pool)
    .sort((a, b) => a.blockNumber - b.blockNumber || a.index - b.index)
    .flatMap((log) => decodePoolLog(log) ?? []);
  return decodedPoolActivity(decoded, deployment, timeOf);
}

/** The wallet and /stats use the same classification for ordered pool events.
 * A conversion or swap that pays an adapter and deposits back is one action. */
export function decodedPoolActivity(
  logs: readonly DecodedLog[],
  deployment: SealPoolDeployment,
  timeOf: (block: number) => number,
) {
  const positions = new Map(
    deployment.positions.map((position) => [
      position.id.toLowerCase(),
      position,
    ]),
  );
  const adapters = new Set(
    [deployment.intentAdapter, deployment.convertAdapter, deployment.rfqAdapter]
      .filter((address) => address !== undefined)
      .map((address) => address.toLowerCase()),
  );
  const events: PoolEvent[] = [];
  const keys = new Map<string, PoolEventKeys>();
  const byTransaction = new Map<string, PoolEventKeys[]>();
  let transact: PoolEvent | undefined;
  // IntentAdapter opens every sale before crediting the buys in the same order.
  // A single pending credit would drop all but the last sale of a multi-fill.
  const credits: PoolEvent[] = [];
  const add = (
    tx: string,
    index: number,
    time: number,
    kind: PoolEvent["kind"],
  ) => {
    const event: PoolEvent = {
      id: `${tx}:${index}`,
      transaction: tx,
      time,
      kind,
    };
    const match: PoolEventKeys = {
      tx,
      batched: false,
      commitments: [],
      nullifiers: [],
      hints: [],
      deposits: [],
      withdrawals: [],
    };
    events.push(event);
    keys.set(event.id, match);
    const rows = byTransaction.get(tx) ?? [];
    rows.push(match);
    byTransaction.set(tx, rows);
    return event;
  };
  for (const [i, log] of logs.entries()) {
    const { tx, index, block } = log;
    if (transact?.transaction !== tx) transact = undefined;
    if (credits[0]?.transaction !== tx) credits.length = 0;
    switch (log.event) {
      case "Transact":
      case "Consolidate": {
        const event = add(tx, index, timeOf(block), "action");
        const match = keys.get(event.id)!;
        match.block = block;
        match.proof = log.event;
        if (log.event === "Transact" && log.cm[0] !== ZeroHash)
          match.payment = log.cm[0];
        match.commitments = [log.cm]
          .flat()
          .filter((cm) => cm !== ZeroHash)
          .map((cm) => BigInt(cm).toString());
        match.nullifiers = log.nf
          .filter((nf) => nf !== ZeroHash)
          .map((nf) => BigInt(nf).toString());
        if (log.hint !== ZeroHash) match.hints.push(log.hint);
        transact = log.event === "Transact" ? event : undefined;
        break;
      }
      case "Payout": {
        const action = transact;
        transact = undefined;
        // A fee-only payout leaves no public withdrawal. Keep its proof private.
        if (
          log.recipient === ZeroAddress ||
          BigInt(log.assets) <= BigInt(log.fee)
        )
          break;
        const adapter = adapters.has(log.recipient);
        if (adapter && !action) break;
        const event = action ?? add(tx, index, timeOf(block), "withdraw");
        keys.get(event.id)!.withdrawals.push({
          recipient: log.recipient,
          asset: log.positionId,
          assets: BigInt(log.assets),
          fee: BigInt(log.fee),
          ...(payoutDeferred(log, logs[i + 1]) ? { deferred: true } : {}),
        });
        if (adapter) {
          if (log.recipient === deployment.intentAdapter?.toLowerCase())
            credits.push(event);
          else credits.unshift(event);
        } else {
          event.kind = "withdraw";
          const position = positions.get(log.positionId);
          if (position) {
            event.symbol = position.symbol as TokenSymbol;
            event.amount = Number(log.assets) / 10 ** position.decimals;
          }
        }
        break;
      }
      case "Deposit": {
        const event =
          credits.shift() ?? add(tx, index, timeOf(block), "deposit");
        const position = positions.get(log.positionId);
        if (position) {
          event.symbol = position.symbol as TokenSymbol;
          if (event.kind === "deposit")
            event.amount = Number(log.amount) / 10 ** position.decimals;
        }
        const match = keys.get(event.id)!;
        match.commitments.push(BigInt(log.cm).toString());
        if (log.hint !== ZeroHash) match.hints.push(log.hint);
        const payout = match.withdrawals.at(-1);
        if (
          event.kind === "action" &&
          payout &&
          payout.recipient === deployment.convertAdapter?.toLowerCase()
        )
          match.conversion = {
            source: payout.asset,
            destination: log.positionId,
          };
        match.deposits.push({
          commitment: log.cm,
          asset: log.positionId,
          assets: BigInt(log.amount),
          hint: log.hint,
        });
        break;
      }
    }
  }
  for (const rows of byTransaction.values())
    if (rows.length > 1) for (const row of rows) row.batched = true;
  // Log order breaks ties between transactions mined in the same block.
  return { events: events.reverse(), keys };
}
