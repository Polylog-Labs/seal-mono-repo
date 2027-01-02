import type { Signer } from "ethers";
import { en, t } from "../../../shared/i18n/core";
import { accountRpc, assertWalletFork } from "../rpc";
import { marketFor } from "./config";
import { closingRate, executeWalletMargin, verifyMarginRoute } from "./chain";
import { marginSponsor, type ConfirmGas } from "./sponsorship";
import { deskMarket, type DeskAccount } from "./desk";
import { useMarginBook } from "./use-margin-book";
import type { OpeningHistory } from "./openings";
import type { MarginTarget } from "./MarginOverview";
import { quoteClose } from "./quotes";
import type {
  DepositProceeds,
  Execution,
  MarginReview,
  Position,
  Review,
} from "./orders";
import { MarketSkeleton } from "./MarketSkeleton";
import MarginDesk from "./MarginDesk";

type LiveProps = DeskAccount & {
  history: OpeningHistory;
  target?: MarginTarget;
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
  history,
  target,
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
  const { data, failed, loading, refresh, afterTrade } = useMarginBook(
    { config, wallet, marginKey, address },
    history,
    "desk",
  );
  const rpc = accountRpc(config);
  const network = marketFor(config)!;
  const active = config.sealPool!.marginAdapters!.find((d) => d.open);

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

  async function submit(review: MarginReview, confirmGas?: ConfirmGas) {
    const opening = review.kind === "open";
    const funding = opening ? review.source.funding : review.position.funding;
    const deployment =
      review.kind === "close" ? review.position.deployment : active;
    const order = opening ? review.quote.order : review.order;
    let result: Execution | undefined;
    await run(async () => {
      if (
        !deployment ||
        !address ||
        (review.kind === "edit" &&
          (review.position.deployment?.poolAdapter !== deployment.poolAdapter ||
            review.position.deployment.walletAdapter !==
              deployment.walletAdapter))
      )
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
        const source = review.kind !== "close" && review.source;
        const shares = review.kind !== "close" && review.shares;
        let sent;
        if ("margin" in order) {
          if (!source || source.funding !== "seal" || !shares)
            throw new Error(
              en("Could not verify the SEAL balance. Refresh and try again."),
            );
          sent = await wallet.sdk.fundMargin(
            connected,
            source.id,
            shares,
            order,
            sponsor,
          );
        } else {
          sent = await wallet.sdk.closeMargin(
            connected,
            deployment.poolAdapter,
            order,
            order.collateral,
          );
        }
        result = { hash: sent.transactionHash };
      }
    }, funding === "seal");
    afterTrade();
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
      target={target}
      {...data}
      hidden={hidden}
      busy={busy}
      progress={progress}
      chainId={config.chainId}
      owner={address}
      canOpen={!!active && !failed}
      canConvert={!!config.sealPool?.convertAdapter}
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
