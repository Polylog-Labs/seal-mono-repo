import { readProtocolFees } from "@seal-pool/sdk/protocol-fees";
import { positionHex } from "@seal-pool/sdk/stark";
import { feeContracts } from "../fee-policy";
import { readOnchainPrices } from "../onchain-prices";
import { valuePortfolio, type UsdPrices } from "../prices";
import { accountRpc } from "../rpc";
import { decodedPoolActivity } from "../seal-pool-activity";
import type { Config, SealPoolDeployment, TokenConfig } from "../types";
import { sealPositionAssets } from "../vault-math";
import { utcDay, type History } from "./history";
import { dateBuckets, type Range } from "./ranges";

type Amounts = Map<string, bigint>;
const tally = () => ({
  deposits: new Map<string, bigint>(),
  withdrawals: new Map<string, bigint>(),
  actions: 0,
  fills: 0,
  transactions: 0,
});
type Tally = ReturnType<typeof tally>;

/** Use the wallet's distinction between deposits, private actions and withdrawals.
 * Keep gross token units from the underlying events, never rounded display amounts.
 * Each proof in a batch or RFQ has its own row. A transaction counts once. */
export function poolStats(
  seal: SealPoolDeployment,
  history: History,
  range: Range,
) {
  const { events, keys } = decodedPoolActivity(
    history.view.logs,
    seal,
    (block) => history.days.get(block)! * 86400,
  );
  const tokens = new Map(
    seal.positions.map((p) => [positionHex(p.id), p.symbol]),
  );
  const total = tally();
  const buckets = dateBuckets(
    history.days.values(),
    history.view.time,
    range,
  ).map((period) => ({ ...period, ...tally() }));
  const first = buckets[0].start;
  const width = buckets[0].end - first + 1;
  const bucket = (day: number) => buckets[Math.floor((day - first) / width)];
  const seen = new Set<string>();
  let unlisted = false;
  for (const event of events) {
    const row = bucket(utcDay(event.time));
    if (!row) continue;
    const match = keys.get(event.id)!;
    const fresh = !seen.has(match.tx);
    seen.add(match.tx);
    for (const target of [row, total]) {
      if (fresh) target.transactions++;
      if (event.kind === "action") {
        target.actions++;
        continue;
      }
      const field = event.kind === "deposit" ? "deposits" : "withdrawals";
      for (const { asset, assets } of match[field]) {
        const symbol = tokens.get(asset);
        if (!symbol) {
          unlisted = true;
          continue;
        }
        const map = target[field];
        map.set(symbol, (map.get(symbol) ?? 0n) + assets);
      }
    }
  }
  for (const settlement of history.settlements) {
    const row = bucket(history.days.get(settlement.block)!);
    if (row) {
      row.fills++;
      total.fills++;
    }
  }
  return { buckets, total, unlisted };
}

export const volumeOf = (tally: Tally, symbol: string) =>
  (tally.deposits.get(symbol) ?? 0n) + (tally.withdrawals.get(symbol) ?? 0n);

/** Current assets are a point-in-time balance, independent of the date selector.
 * Never reconstruct TVL from net deposits: Aave positions also earn yield. */
export async function poolSnapshot(config: Config, history: History) {
  const seal = config.sealPool!;
  const rpc = accountRpc(config);
  const head = history.view.head;
  const [prices, fees, positions] = await Promise.all([
    readOnchainPrices(config).catch((): UsdPrices => ({})),
    readProtocolFees(rpc, feeContracts(config), head.number).catch(
      () => undefined,
    ),
    Promise.all(
      seal.positions.map(async (p) => ({
        symbol: p.symbol,
        assets: await sealPositionAssets(
          rpc,
          seal.pool,
          p.id,
          head.number,
        ).catch(() => undefined),
      })),
    ),
  ]);
  if ((await rpc.getBlock(head.number))?.hash !== head.hash)
    throw new Error("Chain changed during sync");
  return { balances: poolBalances(positions), prices, fees, at: Date.now() };
}

/** Failure to read one vault leaves that token's balance unknown. */
export function poolBalances(positions: { symbol: string; assets?: bigint }[]) {
  const balances = new Map<string, bigint | undefined>();
  for (const { symbol, assets } of positions) {
    const previous = balances.has(symbol) ? balances.get(symbol) : 0n;
    balances.set(
      symbol,
      previous === undefined || assets === undefined
        ? undefined
        : previous + assets,
    );
  }
  return balances;
}

export type Snapshot = Awaited<ReturnType<typeof poolSnapshot>>;

/** Value a complete set of amounts at the snapshot's reference prices.
 * A missing price for an empty position does not affect the sum. */
export function dollars(
  tokens: TokenConfig[],
  amounts: Amounts | Map<string, bigint | undefined>,
  snapshot: Snapshot,
) {
  const positions = [];
  for (const token of tokens) {
    const amount = amounts.has(token.symbol) ? amounts.get(token.symbol) : 0n;
    if (amount === undefined) return;
    positions.push({ token, balance: amount, apr: null, feeBPS: 0 });
  }
  const value = valuePortfolio(positions, snapshot.prices, snapshot.at);
  if (value.complete && Number.isFinite(value.totalUsd)) return value.totalUsd;
}
