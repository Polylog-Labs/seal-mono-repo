import { ZeroAddress } from "ethers";
import { readPayoutPreview } from "@seal-pool/sdk/stark";
import type { MarginFunding } from "../../../shared/margin-markets";
import type { Config } from "../types";
import type { SealAccountWallet } from "../seal-account";
import { accountRpc } from "../rpc";
import { isLocalConfig } from "../config";
import { marketFor } from "./config";
import { closingRate, ownedOpenings, readPositions } from "./chain";
import { readMarket, walletBalances } from "./market";
import type { OpeningHistory } from "./openings";
import { netFundingUsd } from "./funding-history";
import type { MarginMarket, MarginPosition } from "./quotes";
import type { Source } from "./orders";

export type DeskAccount = {
  config: Config;
  wallet?: SealAccountWallet;
  marginKey?: Uint8Array;
  address?: string;
};

export type Snapshot = {
  market: MarginMarket;
  sources: Source[];
  positions: MarginPosition[];
  fees: Partial<Record<MarginFunding, bigint>>;
  incomplete: boolean;
  checkingPositions: boolean;
};

export function deskMarket(config: Config, block: number) {
  // On the local integration fork each cold storage slot requires an upstream
  // request. Load just the funded fixtures there. Public chains enumerate Aave.
  const subset =
    config.chainId === 31337 && config.fork && isLocalConfig(config)
      ? config.tokens.filter((t) => t.symbol !== "ETH").map((t) => t.address)
      : undefined;
  return readMarket(accountRpc(config), marketFor(config)!, block, subset);
}

/** Market, funding and position reads settle independently. A slow or retired
 * adapter must not block the chart, the ticket or a different funding source. */
export async function readDesk(
  { config, wallet, marginKey, address }: DeskAccount,
  signal: AbortSignal,
  history: OpeningHistory,
  publish: (snapshot: Snapshot) => void,
  view: "desk" | "overview" = "desk",
): Promise<Snapshot | undefined> {
  const rpc = accountRpc(config);
  const deployments = config.sealPool!.marginAdapters!;
  const active = view === "desk" ? deployments.find((d) => d.open) : undefined;
  const block = await rpc.getBlockNumber();
  signal.throwIfAborted();
  const chainId = BigInt(config.chainId);
  const owners = [
    ...(address ? [{ wallet: address }] : []),
    ...(marginKey ? [{ key: marginKey }] : []),
  ];
  // Resolve public discovery alongside the desk's market request. On Overview
  // an account without any openings needs no Aave, fee or balance reads.
  const groups = deployments.flatMap((deployment) =>
    owners.map((owner) => ({
      deployment,
      openings: ownedOpenings(
        rpc,
        chainId,
        deployment,
        owner,
        block,
        signal,
        history,
      ).catch(() => undefined),
    })),
  );
  if (view === "overview") {
    // One match is enough to start pricing. Keep the total pending until all
    // other adapters and funding sources have also reported.
    const found = await Promise.any(
      groups.map(async ({ openings }) => {
        if (!(await openings)?.found.length)
          throw new Error("No matching opening.");
        return true;
      }),
    ).catch(() => false);
    signal.throwIfAborted();
    if (!found) {
      const accounts = await Promise.all(groups.map((g) => g.openings));
      if (accounts.some((a) => !a))
        throw new Error("Could not check margin positions.");
      return;
    }
  }
  const rates = active
    ? (["wallet", "seal"] as const).map((funding) => ({
        funding,
        rate: closingRate(rpc, active, funding, block).catch(() => undefined),
      }))
    : [];
  const ready = deskMarket(config, block);
  const network = marketFor(config)!;
  const scans = groups.map(({ deployment, openings }) =>
    openings
      .then(async (accounts) => {
        if (!accounts) return;
        let incomplete = false;
        const positions = await readPositions(
          rpc,
          chainId,
          config.pool,
          { network, ready },
          deployment,
          accounts,
          block,
          signal,
          history,
          () => {
            incomplete = true;
          },
        );
        return { positions, incomplete };
      })
      .catch(() => undefined),
  );
  const market = await ready;
  signal.throwIfAborted();
  const listed = config.walletDeployment!.positions.filter((p) => {
    if (p.symbol === "ETH")
      return p.underlying === ZeroAddress && p.decimals === 18;
    const reserve = market.reserves[p.symbol];
    return (
      reserve &&
      reserve.address.toLowerCase() === p.underlying.toLowerCase() &&
      p.decimals === reserve.decimals
    );
  });
  for (const p of listed) {
    if (p.mode === "idle" && p.symbol !== "ETH")
      market.reserves[p.symbol].settlement = true;
  }

  let snapshot: Snapshot = {
    market,
    sources: [],
    fees: {},
    positions: [],
    incomplete: false,
    checkingPositions: groups.length > 0,
  };
  publish(snapshot);
  function update(patch: Partial<Snapshot>, incomplete: boolean) {
    if (signal.aborted) return;
    snapshot = {
      ...snapshot,
      ...patch,
      incomplete: snapshot.incomplete || incomplete,
    };
    publish(snapshot);
  }
  const tasks = rates.map(async ({ funding, rate }) => {
    const fee = await rate;
    if (fee === undefined) update({}, true);
    else update({ fees: { ...snapshot.fees, [funding]: fee } }, false);
  });
  // Deliver each funding mode together, so its default token cannot change
  // as individual reserves return. Never mutate a published source list.
  async function funding(group: Promise<Source[]>[]) {
    const rows = await Promise.allSettled(group);
    const sources = [...snapshot.sources];
    for (const row of rows)
      if (row.status === "fulfilled") sources.push(...row.value);
    sources.sort((a, b) => a.id.localeCompare(b.id));
    update(
      { sources },
      rows.some((r) => r.status === "rejected"),
    );
  }
  if (active && address)
    tasks.push(
      funding([
        walletBalances(rpc, block, market, address).then((rows) =>
          rows.map(({ symbol, balance }) => ({
            id: symbol,
            funding: "wallet" as const,
            symbol,
            balance,
          })),
        ),
      ]),
    );
  if (active && wallet && marginKey)
    tasks.push(
      funding(
        listed.map(async (p): Promise<Source[]> => {
          // Read the same reserves regardless of private holdings. Only the
          // two largest free notes can fund the opening spend.
          const available = wallet.collectable
            .filter((n) => n.note.asset === BigInt(p.id))
            .slice(0, 2)
            .reduce((sum, n) => sum + n.note.value, 0n);
          const preview = await readPayoutPreview(wallet.sdk.options, p.id);
          return [
            {
              id: p.id,
              funding: "seal",
              symbol: p.symbol,
              mode: p.mode,
              balance: preview.quote(available).assets,
              sharesFor: (amount) =>
                preview.sharesForNet(amount, active.poolAdapter),
            },
          ];
        }),
      ),
    );

  let pending = scans.length;
  for (const scan of scans)
    tasks.push(
      scan.then(async (result) => {
        const found = result?.positions ?? [];
        const positions = [...snapshot.positions, ...found];
        positions.sort((a, b) => a.account.localeCompare(b.account));
        update(
          { positions, checkingPositions: --pending > 0 },
          !result || result.incomplete,
        );
        // Show current equity and controls before any historical RPC calls.
        for (const p of found) {
          signal.throwIfAborted();
          if (!p.opening) continue;
          const usd = await netFundingUsd(
            rpc,
            chainId,
            market,
            p,
            block,
            history,
            signal,
          ).catch(() => undefined);
          if (usd !== undefined)
            update(
              {
                positions: snapshot.positions.map((row) =>
                  row === p ? { ...p, netFundingUsd: usd } : row,
                ),
              },
              false,
            );
        }
      }),
    );
  await Promise.all(tasks);
  signal.throwIfAborted();
  return snapshot;
}
