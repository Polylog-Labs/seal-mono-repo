import { useEffect, useRef, useState } from "react";
import type { Signer } from "ethers";
import { en, t } from "../../../shared/i18n/core";
import { accountRpc, assertWalletFork } from "../rpc";
import { marketFor } from "./config";
import { closingRate, executeWalletMargin, verifyMarginRoute } from "./chain";
import { marginSponsor, type ConfirmGas } from "./sponsorship";
import { deskMarket, readDesk, type DeskAccount, type Snapshot } from "./desk";
import type { OpeningHistory } from "./openings";
import { quoteClose } from "./quotes";
import type { DepositProceeds, Execution, Position, Review } from "./orders";
import { MarketSkeleton } from "./MarketSkeleton";
import MarginDesk from "./MarginDesk";

type LiveProps = DeskAccount & {
  loop: boolean;
  busy: boolean;
  signer: () => Promise<Signer>;
  run: (action: () => Promise<void>, sync: boolean) => Promise<void>;
  progress?: string;
  connect: () => void;
  unlock: () => void;
  deposit: DepositProceeds;
  hidden: boolean;
};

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
  const history = useRef<OpeningHistory>(new Map());
  const loaded = useRef(false);
  const [revision, setRevision] = useState(0);
  const [failed, setFailed] = useState(false);
  const [loading, setLoading] = useState(true);
  const rpc = accountRpc(config);
  const network = marketFor(config)!;
  const active = config.sealPool!.marginAdapters!.find((d) => d.open);
  const refresh = () => setRevision((value) => value + 1);
  // Relayer discovery replaces config while this screen loads. Its key
  // affects sponsorship, but none of these on-chain reads. Restart only
  // for a changed deployment, RPC, account or explicit refresh.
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
          history.current,
          (next) => {
            // Keep a complete ticket mounted during periodic refreshes.
            if (!signal.aborted && !loaded.current) setData(next);
          },
        );
        if (!signal.aborted) {
          loaded.current = true;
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
  }, [
    config.sealPool,
    config.chainId,
    config.local,
    config.fork,
    config.rpcUrl,
    config.rpcFallbacks,
    config.rpcPolicy,
    wallet,
    marginKey,
    address,
    revision,
  ]);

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
