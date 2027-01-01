import { useEffect, useMemo, useState } from "react";
import {
  CONVERT_ADAPTER,
  INTENT_ADAPTER,
  RFQ_ADAPTER,
  positionHex,
} from "@seal-pool/sdk/stark";
import type { Log } from "ethers";
import { t } from "../../shared/i18n/core";
import type { PoolEventKeys } from "./activity-detail";
import type { AccountActivityRow } from "./components/AccountSurfaces";
import { accountRpc } from "./rpc";
import type { PoolEvent } from "./shield-guidance";
import { formatSwapAmount } from "./swap-amount";
import type { Config, SealPoolDeployment } from "./types";

type Action = "swap" | "conversion" | "quote";
const evidence = {
  swap: [INTENT_ADAPTER, "IntentFilled"],
  conversion: [CONVERT_ADAPTER, "Converted"],
  quote: [RFQ_ADAPTER, "RfqSettled"],
} as const;

function adapter(seal: SealPoolDeployment, keys: PoolEventKeys) {
  if (keys.proof !== "Transact") return;
  const paid = keys.withdrawals[0];
  if (paid && keys.deposits.length === 1) {
    if (paid.recipient === seal.intentAdapter?.toLowerCase())
      return { kind: "swap", address: paid.recipient } as const;
    if (paid.recipient === seal.convertAdapter?.toLowerCase())
      return { kind: "conversion", address: paid.recipient } as const;
  }
  if (!paid && keys.batched && keys.payment && seal.rfqAdapter)
    return { kind: "quote", address: seal.rfqAdapter.toLowerCase() } as const;
}

/** Never infer a trade from a nearby deposit or a wallet order. Check the
 * configured adapter's event against this proof in this transaction. */
export function confirmedAction(
  seal: SealPoolDeployment,
  keys: PoolEventKeys,
  logs: readonly Log[],
): Action | undefined {
  const match = adapter(seal, keys);
  if (!match) return;
  const [abi, name] = evidence[match.kind];
  for (const log of logs) {
    if (
      log.removed ||
      log.blockNumber !== keys.block ||
      log.transactionHash.toLowerCase() !== keys.tx ||
      log.address.toLowerCase() !== match.address
    )
      continue;
    const event = abi.parseLog(log);
    if (event?.name !== name) continue;
    const args = event.args;
    if (match.kind === "quote") {
      if (keys.payment === args.makerNote || keys.payment === args.takerNote)
        return "quote";
      continue;
    }
    const [paid] = keys.withdrawals;
    const [bought] = keys.deposits;
    if (args.commitment !== bought.commitment) continue;
    if (
      match.kind === "swap" &&
      positionHex(args.sellPosition) === paid.asset &&
      positionHex(args.buyPosition) === bought.asset &&
      args.sellAmount === paid.assets &&
      args.credit === bought.assets
    )
      return "swap";
    if (
      match.kind === "conversion" &&
      positionHex(args.fromPosition) === paid.asset &&
      positionHex(args.toPosition) === bought.asset &&
      args.amount === bought.assets
    )
      return "conversion";
  }
}

/** Enrich only visible public proofs. The RPC sees the configured adapter and a
 * block range, never order IDs, account addresses, commitments or nullifiers. */
export function usePublicActions(
  config: Config,
  rows: readonly PoolEvent[],
  keys: ReadonlyMap<string, PoolEventKeys>,
) {
  // Share one read for all matching proofs in a block, including while a
  // second page is arriving. Recheck each proof against its own log data.
  const reads = useMemo(() => new Map<string, Promise<Log[]>>(), [config]);
  const [results, setResults] = useState(
    () => new Map<PoolEventKeys, Action>(),
  );
  useEffect(() => {
    const seal = config.sealPool;
    if (!seal || !rows.length) return;
    let stopped = false;
    const actions = new Map<PoolEventKeys, Action>();
    const pending = rows.flatMap(({ id, kind }) => {
      const key = kind === "action" && keys.get(id);
      if (!key || key.block === undefined) return [];
      const match = adapter(seal, key);
      if (!match) return [];
      const { address } = match;
      const block = key.block;
      return [
        async () => {
          const cacheKey = address + ":" + block;
          let request = reads.get(cacheKey);
          if (!request) {
            const [abi, name] = evidence[match.kind];
            request = accountRpc(config).getLogs({
              address,
              topics: [abi.getEvent(name)!.topicHash],
              fromBlock: block,
              toBlock: block,
            });
            reads.set(cacheKey, request);
          }
          try {
            const action = confirmedAction(seal, key, await request);
            if (action) actions.set(key, action);
          } catch {
            // A failed read leaves the amounts hidden and can be retried.
            if (reads.get(cacheKey) === request) reads.delete(cacheKey);
          }
        },
      ];
    });
    const read = async () => {
      for (let i = 0; i < pending.length; i += 4) {
        await Promise.all(pending.slice(i, i + 4).map((lookup) => lookup()));
        if (stopped) return;
        setResults(new Map(actions));
      }
    };
    void read();
    return () => {
      stopped = true;
    };
  }, [config, rows, keys, reads]);
  return results;
}

export function publicActionRow(
  seal: SealPoolDeployment,
  keys: PoolEventKeys,
  action?: Action,
): Pick<AccountActivityRow, "title" | "swap"> {
  if (keys.proof === "Consolidate") return { title: t("Note consolidation") };
  if (action === "quote") return { title: t("Private quote") };
  if (action === "conversion") return { title: t("Position conversion") };
  if (action === "swap") {
    const side = ({ asset, assets }: { asset: string; assets: bigint }) => {
      const position = seal.positions.find((p) => p.id.toLowerCase() === asset);
      if (!position) return;
      const { decimals, symbol } = position;
      return {
        symbol,
        text: `${formatSwapAmount(assets, decimals, symbol, "nearest")} ${symbol}`,
      };
    };
    const sold = side(keys.withdrawals[0]);
    const bought = side(keys.deposits[0]);
    if (sold && bought)
      return {
        title: t("Swap", undefined, "activity"),
        swap: { sold, bought: { ...bought, state: "received" } },
      };
  }
  return { title: t("Private action") };
}
