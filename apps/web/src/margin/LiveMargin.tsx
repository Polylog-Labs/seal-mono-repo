import { useEffect, useState } from "react";
import { ZeroAddress, type Signer } from "ethers";
import { walletBalances } from "./market";
import { readPayoutPreview } from "@seal-pool/sdk/stark";
import { en, t } from "../../../shared/i18n/core";
import { type MarginFunding } from "../../../shared/margin-markets";
import type { Config } from "../types";
import type { SealAccountWallet } from "../seal-account";
import { accountRpc, assertWalletFork } from "../rpc";
import { isLocalConfig } from "../config";
import { marketFor } from "./config";
import {
  closingRate,
  executeWalletMargin,
  readMarket,
  readPositions,
  verifyMarginRoute,
} from "./chain";
import { marginSponsor, type ConfirmGas } from "./sponsorship";
import { quoteClose, type MarginMarket, type MarginPosition } from "./quotes";
import type {
  DepositProceeds,
  Execution,
  Position,
  Review,
  Source,
} from "./orders";
import { MarketSkeleton } from "./MarketSkeleton";
import MarginDesk from "./MarginDesk";

type LiveProps = {
  config: Config;
  loop: boolean;
  busy: boolean;
  wallet?: SealAccountWallet;
  marginKey?: Uint8Array;
  address?: string;
  signer: () => Promise<Signer>;
  run: (action: () => Promise<void>, sync: boolean) => Promise<void>;
  progress?: string;
  connect: () => void;
  unlock: () => void;
  deposit: DepositProceeds;
  hidden: boolean;
};

type Snapshot = {
  market: MarginMarket;
  sources: Source[];
  positions: MarginPosition[];
  fees: Partial<Record<MarginFunding, bigint>>;
  incomplete: boolean;
};

function deskMarket(config: Config, block: number) {
  // On the local integration fork each cold storage slot requires an upstream
  // request. Load just the funded fixtures there. Public chains enumerate Aave.
  const subset =
    config.chainId === 31337 && config.fork && isLocalConfig(config)
      ? config.tokens.filter((t) => t.symbol !== "ETH").map((t) => t.address)
      : undefined;
  return readMarket(accountRpc(config), marketFor(config)!, block, subset);
}

async function readDesk(
  {
    config,
    wallet,
    marginKey,
    address,
  }: Pick<LiveProps, "config" | "wallet" | "marginKey" | "address">,
  signal: AbortSignal,
): Promise<Snapshot> {
  const rpc = accountRpc(config);
  const deployments = config.sealPool!.marginAdapters!;
  const active = deployments.find((d) => d.open);
  const block = await rpc.getBlockNumber();
  const market = await deskMarket(config, block);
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
  const positions: MarginPosition[] = [];
  const sources: Source[] = [];
  const fees: Snapshot["fees"] = {};
  const tasks: Promise<void>[] = [];
  for (const deployment of deployments) {
    const scan = async (owner: { wallet: string } | { key: Uint8Array }) => {
      positions.push(
        ...(await readPositions(
          rpc,
          BigInt(config.chainId),
          config.pool,
          market,
          deployment,
          owner,
          block,
          signal,
        )),
      );
    };
    if (address) tasks.push(scan({ wallet: address }));
    if (marginKey) tasks.push(scan({ key: marginKey }));
  }
  if (active) {
    for (const funding of ["wallet", "seal"] as const)
      tasks.push(
        closingRate(rpc, active, funding, block).then((rate) => {
          fees[funding] = rate;
        }),
      );
    if (address)
      tasks.push(
        walletBalances(rpc, block, market, address).then((rows) => {
          for (const { symbol, balance } of rows)
            sources.push({ id: symbol, funding: "wallet", symbol, balance });
        }),
      );
    if (wallet && marginKey)
      for (const p of listed) {
        // Opening is a single pool spend. The wallet orders free notes largest first.
        const available = wallet.collectable
          .filter((n) => n.note.asset === BigInt(p.id))
          .slice(0, 2)
          .reduce((sum, n) => sum + n.note.value, 0n);
        tasks.push(
          readPayoutPreview(wallet.sdk.options, p.id).then((preview) => {
            sources.push({
              id: p.id,
              funding: "seal",
              symbol: p.symbol,
              mode: p.mode,
              balance: preview.quote(available).assets,
              sharesFor: (amount) =>
                preview.sharesForNet(amount, active.poolAdapter),
            });
          }),
        );
      }
  }
  // A retired adapter or an unrelated unavailable reserve must not prevent
  // closing a position on another verified route.
  const results = await Promise.allSettled(tasks);
  return {
    market,
    fees,
    sources: sources.sort((a, b) => a.id.localeCompare(b.id)),
    positions: positions.sort((a, b) => a.account.localeCompare(b.account)),
    incomplete: results.some((r) => r.status === "rejected"),
  };
}

export default function LiveMargin({
  config,
  loop,
  busy,
  wallet,
  address,
  marginKey,
  signer,
  run,
  progress,
  connect,
  unlock,
  deposit,
  hidden,
}: LiveProps) {
  const [data, setData] = useState<Snapshot>();
  const [revision, setRevision] = useState(0);
  const [failed, setFailed] = useState(false);
  const [loading, setLoading] = useState(true);
  const rpc = accountRpc(config);
  const network = marketFor(config)!;
  const active = config.sealPool!.marginAdapters!.find((d) => d.open);
  const refresh = () => setRevision((value) => value + 1);
  useEffect(() => {
    const controller = new AbortController();
    const { signal } = controller;
    let timer: number;
    async function load() {
      setLoading(true);
      try {
        const snapshot = await readDesk(
          { config, wallet, marginKey, address },
          signal,
        );
        if (!signal.aborted) {
          setData(snapshot);
          setFailed(false);
        }
      } catch {
        if (!signal.aborted) setFailed(true);
      } finally {
        if (!signal.aborted) {
          setLoading(false);
          timer = window.setTimeout(() => {
            if (!document.hidden) void load();
          }, 45_000);
        }
      }
    }
    const visible = () => {
      if (!document.hidden) refresh();
    };
    document.addEventListener("visibilitychange", visible);
    void load();
    return () => {
      controller.abort();
      window.clearTimeout(timer);
      document.removeEventListener("visibilitychange", visible);
    };
  }, [config, wallet, marginKey, address, revision]);

  async function reviewClose(position: Position): Promise<Review> {
    const deployment = position.deployment!;
    const block = await rpc.getBlockNumber();
    const [market, closingBps] = await Promise.all([
      deskMarket(config, block),
      closingRate(rpc, deployment, position.funding, block),
    ]);
    return {
      kind: "close",
      position,
      order: await quoteClose(market, position, closingBps),
      closingBps,
    };
  }

  async function submit(review: Review, confirmGas?: ConfirmGas) {
    const opening = review.kind === "open";
    const funding = opening ? review.source.funding : review.position.funding;
    const deployment = opening ? active : review.position.deployment;
    const order = opening ? review.quote.order : review.order;
    let result: Execution | undefined;
    await run(async () => {
      if (!deployment || !address)
        throw new Error(en("Review the position again."));
      async function checkedSigner() {
        const connected = await signer();
        await assertWalletFork(config, connected.provider);
        if (
          (await connected.getAddress()).toLowerCase() !==
          address?.toLowerCase()
        )
          throw new Error(en("Reconnect the wallet used for the review."));
        return connected;
      }
      const sponsor =
        confirmGas && opening
          ? await marginSponsor(
              config,
              rpc,
              data!.market,
              deployment,
              address,
              checkedSigner,
              confirmGas,
            )
          : undefined;
      if (funding === "wallet") {
        result = await executeWalletMargin(
          rpc,
          checkedSigner,
          address,
          network,
          config.pool,
          deployment,
          order,
          sponsor,
        );
      } else {
        if (!wallet || !marginKey)
          throw new Error(en("Open your SEAL account first."));
        const block = await rpc.getBlock("latest");
        if (!block || block.timestamp >= order.deadline)
          throw new Error(en("This quote expired. Review the position again."));
        await verifyMarginRoute(
          rpc,
          network,
          config.pool,
          deployment,
          "seal",
          block.number,
        );
        const connected = await checkedSigner();
        const sent =
          review.kind === "open"
            ? await wallet.sdk.fundMargin(
                connected,
                review.source.id,
                review.shares!,
                review.quote.order,
                sponsor,
              )
            : await wallet.sdk.closeMargin(
                connected,
                deployment.poolAdapter,
                review.order,
                review.order.collateral,
              );
        result = { hash: sent.transactionHash };
      }
    }, funding === "seal");
    refresh();
    return result;
  }

  if (!data && (!failed || loading)) return <MarketSkeleton loop={loop} />;
  if (!data)
    return (
      <section className="panel position-panel" role="status">
        <p>{t("Could not load Aave markets.")}</p>
        <button
          className="button secondary"
          onClick={refresh}
          disabled={loading}
        >
          {t("Try again")}
        </button>
      </section>
    );
  return (
    <MarginDesk
      loop={loop}
      {...data}
      hidden={hidden}
      busy={busy}
      progress={progress}
      chainId={config.chainId}
      owner={address}
      canOpen={!!active && !failed}
      needsWallet={!address}
      needsSeal={!wallet || !marginKey}
      connect={connect}
      unlock={unlock}
      refresh={refresh}
      loading={loading}
      failed={failed}
      canSponsor={
        !!(active?.sponsor && config.relayerUrl && config.relayerSubmissionKey)
      }
      reviewClose={reviewClose}
      submit={submit}
      deposit={deposit}
    />
  );
}
