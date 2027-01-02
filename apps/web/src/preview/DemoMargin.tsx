import { t } from "../../../shared/i18n/core";
import type { Config } from "../types";
import type { useTradingMarket } from "./use-trading-market";
import { MarketSkeleton } from "../margin/MarketSkeleton";
import MarginDesk from "../margin/MarginDesk";
import type { MarginTarget } from "../margin/MarginOverview";
import { readPublicMarket } from "../market/read-public-market";
import { parsePublicGas } from "../public-gas";
import { sponsoredCost, type ConfirmGas } from "../margin/sponsorship";
import { quoteClose } from "../margin/quotes";
import type { DepositProceeds, MarginReview } from "../margin/orders";
import type { DemoState } from "./demo";
import type { DemoPosition } from "./demo-notes";
import {
  DEMO_CLOSING_BPS,
  applyDemoMargin,
  demoMarginPositions,
  demoMarginSources,
  demoProceeds,
} from "./margin";

export default function DemoMargin({
  config,
  prices,
  target,
  loop,
  account,
  positions,
  hidden,
  deposit,
  commit,
}: {
  config: Config;
  prices: ReturnType<typeof useTradingMarket>;
  target?: MarginTarget;
  loop: boolean;
  account: DemoState;
  positions: DemoPosition[];
  hidden: boolean;
  deposit: DepositProceeds;
  commit: (update: (current: DemoState) => DemoState) => Promise<void>;
}) {
  const { market, failed, loading, refresh } = prices;
  if (!market && (!failed || loading)) return <MarketSkeleton loop={loop} />;
  if (!market)
    return (
      <section role="status" className="panel position-panel">
        <p>{t("Could not load Aave markets.")}</p>
        <button
          className="button secondary"
          disabled={loading}
          onClick={refresh}
        >
          {t("Retry")}
        </button>
      </section>
    );
  const sources = demoMarginSources(market, account, positions);
  const held = demoMarginPositions(market, account);
  return (
    <MarginDesk
      loop={loop}
      target={target}
      market={market}
      hidden={hidden}
      canOpen={!failed}
      canConvert
      canSponsor
      sandbox
      {...{ loading, failed, refresh }}
      sources={sources}
      positions={held}
      incomplete={held.length !== (account.leveragedPositions?.length ?? 0)}
      fees={{ wallet: DEMO_CLOSING_BPS, seal: DEMO_CLOSING_BPS }}
      deposit={deposit}
      reviewClose={async (position) => ({
        kind: "close",
        position,
        closingBps: DEMO_CLOSING_BPS,
        order: await quoteClose(market, position, DEMO_CLOSING_BPS),
      })}
      submit={async (review: MarginReview, confirmGas?: ConfirmGas) => {
        let gasUsdc = 0n;
        if (review.kind === "open" && confirmGas) {
          const data = await readPublicMarket(
            "gas",
            config.chainId,
            AbortSignal.timeout(10_000),
          );
          const gas = parsePublicGas(data.gas, config.chainId);
          const { USDC, WETH } = market.reserves;
          if (!gas || !USDC.price || !WETH.price)
            throw new Error("Could not check the current gas price.");
          // Approximate opening sizes measured on the fork. The sandbox never
          // creates a real proof, requests a signature or contacts the relayer.
          const units =
            review.source.funding === "wallet" ? 1_300_000n : 6_800_000n;
          const divisor = USDC.price * 10n ** 12n;
          const networkUsdc =
            (BigInt(gas.gasPriceWei) * units * WETH.price + divisor - 1n) /
            divisor;
          gasUsdc = sponsoredCost(networkUsdc);
          if (
            !(await confirmGas({
              networkUsdc,
              fee: gasUsdc,
              expiresAt: Math.floor(Date.now() / 1000) + 120,
            }))
          )
            return;
        }
        const proceeds =
          review.kind === "close"
            ? await demoProceeds(market, review.position, review.order.poolFee)
            : review.kind === "edit"
              ? (review.proceeds ?? 0n)
              : 0n;
        await commit((current) =>
          applyDemoMargin(
            market,
            current,
            review,
            proceeds,
            crypto.randomUUID(),
            Date.now(),
            gasUsdc,
          ),
        );
        return {
          proceeds:
            review.kind !== "open" &&
            review.position.funding === "wallet" &&
            proceeds > 0n
              ? proceeds
              : undefined,
        };
      }}
    />
  );
}
