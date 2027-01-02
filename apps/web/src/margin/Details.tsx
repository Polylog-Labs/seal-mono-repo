import {
  useEffect,
  useLayoutEffect,
  useRef,
  useState,
  type ReactNode,
} from "react";
import { ArrowLeft, ArrowUpRight, CircleHelp, RefreshCw } from "lucide-react";
import { t } from "../../../shared/i18n/core";
import {
  marginPair,
  type MarginSide,
  type MarginToken,
  type MarginFunding,
} from "../../../shared/margin-markets";
import { YieldHistory } from "./PriceChart";
import { useStakingRate } from "./use-staking-rate";
import { leverageLabel } from "./Leverage";
import { TokenPair } from "../components/TokenBadge";
import { ASSETS, type TokenSymbol } from "../assets";
import { decimalUnits } from "../number-format";
import {
  tokenAmountText,
  formatTokenNumber,
  type AmountRounding,
} from "../token-amount";
import { pct } from "./format";
import { transactionExplorerUrl } from "../transaction-explorer";
import {
  WAD,
  RAY,
  risk,
  netApr,
  type MarginMarket,
  type Exposure,
} from "./quotes";
import type { ConfirmGas, GasPayment } from "./sponsorship";
import type { Source, Review, Execution, DepositProceeds } from "./orders";

export const title = (side: MarginSide, symbol = "WETH") =>
  side === "loop"
    ? t("Looped yield")
    : side === "long"
      ? t("Long {symbol}", { symbol })
      : t("Short {symbol}", { symbol });
export const sourceName = (funding: MarginFunding) =>
  funding === "seal" ? t("SEAL balance") : t("Wallet");
export const sourceMode = (source: Source) =>
  source.mode === "aave"
    ? t("{symbol} · Aave", { symbol: source.symbol })
    : source.mode === "idle"
      ? t("{symbol} · Idle", { symbol: source.symbol })
      : source.symbol;
export { pct };
export const healthText = (value?: bigint) =>
  value === undefined
    ? "—"
    : value > 10000n * WAD
      ? "∞"
      : (Number(value / (WAD / 100n)) / 100).toFixed(2);
export const priceText = (symbol: string, price: number) =>
  formatTokenNumber(price, symbol, "nearest") + " " + symbol;
export const shortAddress = (address: string) =>
  address.slice(0, 6) + "…" + address.slice(-4);
export function amount(
  market: MarginMarket,
  value: bigint,
  symbol: MarginToken,
  rounding: AmountRounding = "nearest",
) {
  const decimals = symbol === "ETH" ? 18 : market.reserves[symbol].decimals;
  return (
    <span title={decimalUnits(value, decimals) + " " + symbol}>
      {tokenAmountText(value, decimals, symbol, rounding)}
    </span>
  );
}
export function Row({
  label,
  children,
}: {
  label: ReactNode;
  children: ReactNode;
}) {
  return (
    <div className="margin-line">
      <dt>{label}</dt>
      <dd>{children}</dd>
    </div>
  );
}

/** Interpolate the debt ratio, which also sets the gauge and liquidation price.
 * A drag only updates the destination. Restarting a tween on every input event
 * can starve the first animation frame on high refresh rate displays. */
function useAnimatedHealth(target: number | undefined) {
  const goal = useRef<number | undefined>(undefined);
  const current = useRef<number | undefined>(undefined);
  const raf = useRef<number | undefined>(undefined);
  const [frame, setFrame] = useState(target);
  useLayoutEffect(() => {
    goal.current = target ? 1 / target : undefined;
    const motion = window.matchMedia("(prefers-reduced-motion: reduce)");
    if (!goal.current || !current.current || motion.matches) {
      if (raf.current !== undefined) cancelAnimationFrame(raf.current);
      raf.current = undefined;
      current.current = goal.current;
      setFrame(target);
      return;
    }
    if (raf.current !== undefined || current.current === goal.current) return;
    let previous = performance.now();
    function tick(now: number) {
      const destination = goal.current!;
      const delta = current.current! - destination;
      const ratio =
        destination + delta * Math.exp(-Math.max(1, now - previous) / 35);
      previous = now;
      const done = Math.abs(ratio - destination) < 0.00008;
      current.current = done ? destination : ratio;
      setFrame(1 / current.current);
      raf.current = done ? undefined : requestAnimationFrame(tick);
    }
    raf.current = requestAnimationFrame(tick);
  }, [target]);
  useLayoutEffect(
    () => () => {
      if (raf.current !== undefined) cancelAnimationFrame(raf.current);
      raf.current = undefined;
    },
    [],
  );
  return target ? (frame ?? target) : undefined;
}

export function Outlook({
  market,
  side,
  quote,
  sandbox,
  refresh,
  loading,
  pending,
}: {
  market: MarginMarket;
  side: MarginSide;
  quote?: Exposure;
  sandbox?: boolean;
  pending: boolean;
  refresh?: () => void;
  loading?: boolean;
}) {
  const pair = marginPair(market.network, side, market.instrument);
  const loop = side === "loop";
  const staking = useStakingRate(loop);
  const rate =
    quote && (!loop || staking)
      ? netApr(market, quote, staking?.apr ?? 0)
      : undefined;
  const { health, price } = risk(
    market,
    side,
    quote?.collateral ?? 0n,
    quote?.debt ?? 0n,
  );
  const factor = useAnimatedHealth(health ? Number(health) / 1e18 : undefined);
  const liquidation = !factor
    ? undefined
    : side === "short"
      ? price * factor
      : price / factor;
  const c = market.reserves[pair.collateral];
  const d = market.reserves[pair.debt];
  const buffer = liquidation && Math.abs(liquidation / price - 1);
  return (
    <section className="margin-panel margin-outlook" aria-busy={pending}>
      <header className="margin-between">
        <div className="margin-inline">
          <TokenPair first={pair.collateral} second={pair.debt} />
          <h3>
            {pair.base} / {pair.quote}
          </h3>
        </div>
        <button
          type="button"
          className="margin-text"
          disabled={loading}
          onClick={refresh}
          aria-label={t("Refresh markets")}
          title={t("Refresh markets")}
        >
          <RefreshCw size={16} />
        </button>
      </header>
      <div className="margin-key">
        <div>
          <span>{t("Oracle price")}</span>
          <strong>{priceText(pair.quote, price)}</strong>
        </div>
        <div>
          <span>{t("Est. liquidation price")}</span>
          <strong>
            {liquidation ? priceText(pair.quote, liquidation) : "—"}
          </strong>
        </div>
      </div>
      <YieldHistory market={market} sandbox={sandbox} />
      <div className="margin-health">
        <div className="margin-between">
          <b>{t("Health factor")}</b>
          <strong>
            {factor ? (Math.floor(factor * 100) / 100).toFixed(2) : "—"}
          </strong>
        </div>
        <div className="margin-gauge" aria-hidden="true">
          {factor && (
            <i
              style={{
                left:
                  Math.min(99, Math.max(1, (1 - 0.92 / factor) * 100)) + "%",
              }}
            />
          )}
        </div>
        <p>
          {buffer
            ? side === "short"
              ? t("A {change} rise could trigger liquidation.", {
                  change: pct(buffer),
                })
              : t("A {change} drop could trigger liquidation.", {
                  change: pct(buffer),
                })
            : t("Aave can liquidate the position below 1.00.")}
        </p>
      </div>
      <dl>
        <Row label={t("Collateral")}>
          {quote
            ? amount(market, quote.collateral, pair.collateral)
            : pair.collateral}
        </Row>
        <Row label={t("Debt")}>
          {quote ? amount(market, quote.debt, pair.debt, "up") : pair.debt}
        </Row>
        <Row label={t("Supply APR")}>
          {pct(Number(c.supplyRate) / Number(RAY))}
        </Row>
        <Row label={t("Borrow APR")}>
          {pct(Number(d.borrowRate) / Number(RAY))}
        </Row>
        {loop && (
          <Row label={t("stETH staking APR · Ethereum")}>
            {staking ? (
              <time
                dateTime={new Date(staking.reportedAt).toISOString()}
                title={new Date(staking.reportedAt).toLocaleString()}
              >
                {pct(staking.apr)}
              </time>
            ) : (
              "—"
            )}
          </Row>
        )}
        <Row label={t("Est. net APR")}>
          <span
            className={
              rate === undefined
                ? ""
                : rate >= 0
                  ? "margin-positive"
                  : "margin-negative"
            }
          >
            {rate === undefined ? "—" : pct(rate)}
          </span>
        </Row>
      </dl>
      <p className="margin-help">
        <CircleHelp size={15} />
        <span>
          {loop
            ? staking
              ? t(
                  "wstETH tracks stETH rewards on Ethereum. Net APR includes staking and Aave interest, less borrowing costs. Fees and price changes are excluded.",
                )
              : t(
                  "The latest Ethereum stETH rate is unavailable. Net APR will appear when it returns.",
                )
            : t(
                "Net APR estimates supply interest minus borrowing costs on your margin. Rates vary. Fees and price changes are excluded.",
              )}
        </span>
      </p>
    </section>
  );
}

/** Inline for trading so the chart and selected pair keep their geometry. */
export function TicketPanel({
  heading,
  subtitle,
  busy,
  close,
  children,
}: {
  heading: string;
  subtitle?: string;
  busy?: boolean;
  close: () => void;
  children: ReactNode;
}) {
  const ref = useRef<HTMLElement>(null);
  useLayoutEffect(() => {
    if (!ref.current) return;
    ref.current.focus({ preventScroll: true });
    ref.current.scrollIntoView({ block: "nearest" });
  }, [heading]);
  return (
    <section
      ref={ref}
      tabIndex={-1}
      className="margin-panel margin-ticket mt-review"
      aria-label={heading}
    >
      <header className="mt-ticket-title">
        <b>{heading}</b>
        {subtitle && (
          <button
            type="button"
            className="margin-text"
            disabled={busy}
            onClick={close}
          >
            <ArrowLeft size={15} />
            {t("Back")}
          </button>
        )}
      </header>
      {subtitle && <strong className="mt-subtitle">{subtitle}</strong>}
      {children}
    </section>
  );
}

export function ReviewDialog({
  review,
  market,
  owner,
  sandbox,
  busy,
  close,
  confirm,
  expired,
  progress,
  canSponsor,
  walletUsdc,
}: {
  progress?: string;
  review: Review;
  market: MarginMarket;
  owner?: string;
  sandbox?: boolean;
  busy: boolean;
  canSponsor?: boolean;
  walletUsdc?: bigint;
  close: () => void;
  confirm: (request?: ConfirmGas) => void;
  expired: boolean;
}) {
  const [usdc, setUsdc] = useState(
    review.kind === "open" && review.quote.side !== "loop",
  );
  const [approved, setApproved] = useState(false);
  const [payment, setPayment] = useState<GasPayment>();
  const consent = useRef<((accepted: boolean) => void) | undefined>(undefined);
  const mounted = useRef(false);
  const ask: ConfirmGas = (cost) =>
    new Promise((resolve) => {
      if (!mounted.current) return resolve(false);
      consent.current = resolve;
      setPayment(cost);
    });
  function settle(accepted: boolean) {
    setApproved(accepted);
    consent.current?.(accepted);
    consent.current = undefined;
    setPayment(undefined);
  }
  useEffect(() => {
    mounted.current = true;
    return () => {
      mounted.current = false;
      consent.current?.(false);
    };
  }, []);
  useEffect(() => {
    if (!payment) return;
    const timer = window.setTimeout(
      () => settle(false),
      expired ? 0 : Math.max(0, payment.expiresAt * 1000 - Date.now()),
    );
    return () => window.clearTimeout(timer);
  }, [payment, expired]);
  const opening = review.kind === "open";
  const side = opening ? review.quote.side : review.position.side;
  const pair = marginPair(
    market.network,
    side,
    opening ? review.quote.instrument : review.position.instrument,
  );
  const order = opening ? review.quote.order : review.order;
  const funding = opening ? review.source.funding : review.position.funding;
  const seal = funding === "seal";
  const payUsdc = opening && canSponsor && usdc;
  const usdcInput =
    opening && !seal && pair.input === "USDC" ? review.quote.order.margin : 0n;
  const lowBalance = payment && (walletUsdc ?? 0n) < payment.fee + usdcInput;
  const riskAtLimit =
    opening &&
    risk(
      market,
      side,
      pair.stake ? order.minAssetsOut : review.quote.collateral,
      order.maxDebt,
      review.quote.instrument,
      review.quote.order.eModeCategory ?? 0,
    );
  return (
    <TicketPanel
      heading={opening ? t("Review position") : t("Review close")}
      subtitle={
        title(side, pair.base) +
        (side === "loop" ? "" : " / " + pair.quote) +
        (opening ? "  ·  " + leverageLabel(review.quote.leverage) : "")
      }
      busy={busy}
      close={close}
    >
      <div className="margin-dialog-content">
        <dl>
          <Row label={opening ? t("Funding") : t("Return to")}>
            {sourceName(funding)}
          </Row>
          {owner && (
            <Row label={t("Gas payer")}>
              <span title={owner}>{shortAddress(owner)}</span>
            </Row>
          )}
          {opening ? (
            <>
              <Row
                label={
                  review.source.mode
                    ? sourceMode(review.source)
                    : t("Margin amount")
                }
              >
                {amount(
                  market,
                  review.quote.order.margin,
                  review.source.symbol,
                )}
              </Row>
              <Row
                label={pair.stake ? t("Minimum collateral") : t("Collateral")}
              >
                {amount(
                  market,
                  pair.stake ? order.minAssetsOut : review.quote.collateral,
                  pair.collateral,
                  "down",
                )}
              </Row>
              <Row label={t("Maximum debt")}>
                {amount(market, order.maxDebt, pair.debt, "up")}
              </Row>
              {riskAtLimit && (
                <Row label={t("Health at quote limits")}>
                  <span
                    className={
                      riskAtLimit.health &&
                      riskAtLimit.health < 12n * 10n ** 17n
                        ? "margin-warning"
                        : ""
                    }
                  >
                    {healthText(riskAtLimit.health)}
                  </span>
                </Row>
              )}
              {!!review.quote.order.eModeCategory && (
                <Row label={t("Aave eMode")}>
                  #{review.quote.order.eModeCategory}
                </Row>
              )}
              <Row label={t("Closing fee on collateral")}>
                {pct(Number(review.closingBps) / 10000)}
              </Row>
            </>
          ) : (
            <>
              {!sandbox && (
                <Row label={t("Position")}>
                  <span title={review.position.account}>
                    {shortAddress(review.position.account)}
                  </span>
                </Row>
              )}
              <Row label={t("Collateral")}>
                {amount(market, review.position.collateral, pair.collateral)}
              </Row>
              <Row label={t("Repay up to")}>
                {amount(market, order.maxDebt, pair.debt, "up")}
              </Row>
              <Row label={t("Maximum swap cost")}>
                {amount(market, order.maxSwapInput, pair.collateral, "up")}
              </Row>
              <Row label={t("Maximum closing fee")}>
                {amount(
                  market,
                  review.order.maxProtocolFee,
                  pair.collateral,
                  "up",
                )}
              </Row>
              <Row label={t("Minimum received")}>
                {amount(market, order.minAssetsOut, pair.collateral, "down")}
              </Row>
            </>
          )}
          {order.maxFlashFee > 0n && (
            <Row label={t("Flash loan fee limit")}>
              {amount(
                market,
                order.maxFlashFee,
                opening ? pair.collateral : pair.debt,
                "up",
              )}
            </Row>
          )}
        </dl>
        {opening && (
          <p
            className={
              "margin-review-risk" +
              (review.quote.leverage > 300 ? " margin-warning" : "")
            }
          >
            <CircleHelp size={15} />
            <span>
              {review.quote.leverage > 300 &&
                t("Above 3×, losses and liquidation risk increase.") + " "}
              {t("Aave can liquidate the position below 1.00.")}
            </span>
          </p>
        )}
        {opening && canSponsor && (
          <div className="margin-gas">
            <b>{t("Pay gas with")}</b>
            <div
              className="margin-toggle"
              role="group"
              aria-label={t("Pay gas with")}
            >
              <button
                type="button"
                aria-pressed={!usdc}
                disabled={busy}
                onClick={() => setUsdc(false)}
              >
                {t("Wallet · ETH")}
              </button>
              <button
                type="button"
                aria-pressed={usdc}
                disabled={busy}
                onClick={() => setUsdc(true)}
              >
                {t("Relayer · USDC")}
              </button>
            </div>
            {payUsdc &&
              (payment ? (
                <dl aria-live="polite">
                  <Row label={t("Estimated gas")}>
                    {decimalUnits(payment.networkUsdc, 6)} USDC
                  </Row>
                  <Row label={t("Relayer fee · 10%")}>
                    {decimalUnits(payment.fee - payment.networkUsdc, 6)} USDC
                  </Row>
                  <Row label={t("Total from wallet")}>
                    {decimalUnits(payment.fee, 6)} USDC
                  </Row>
                </dl>
              ) : (
                <p>
                  {t(
                    "The relayer charges estimated gas plus 10% in wallet USDC. Review the exact fee before signing.",
                  )}
                </p>
              ))}
            {lowBalance && (
              <p role="alert">{t("Insufficient wallet USDC for gas.")}</p>
            )}
          </div>
        )}
        {!seal && opening && !sandbox && (
          <p>{t("A first token approval may require ETH.")}</p>
        )}
        {!opening && (
          <p>
            {seal
              ? t(
                  "The remaining collateral goes straight to your idle SEAL balance.",
                )
              : market.reserves[pair.collateral].settlement
                ? t(
                    "The remaining collateral goes to your wallet. You can deposit it into SEAL in a separate step.",
                  )
                : t("The remaining collateral goes to your wallet.")}
          </p>
        )}
        <p className={sandbox ? "margin-simulated" : "margin-privacy"}>
          {sandbox
            ? t("Sandbox only. No real funds move.")
            : payUsdc
              ? t(
                  "Your USDC payer address is publicly linked to this position, including when you use SEAL.",
                )
              : t(
                  "Your wallet pays gas. The wallet address, position, collateral and debt are public, including when you use SEAL.",
                )}
        </p>
        {expired && (
          <p role="alert">
            {t("This quote expired. Review the position again.")}
          </p>
        )}
        {payment ? (
          <>
            <button
              className="button primary full-width"
              disabled={expired || lowBalance}
              onClick={() => settle(true)}
            >
              {t("Pay {fee} USDC and open", {
                fee: decimalUnits(payment.fee, 6),
              })}
            </button>
            <button
              type="button"
              className="margin-text"
              onClick={() => settle(false)}
            >
              {t("Cancel")}
            </button>
          </>
        ) : (
          <button
            className="button primary full-width"
            disabled={busy || expired}
            onClick={() => confirm(payUsdc ? ask : undefined)}
          >
            {busy
              ? progress ||
                (payUsdc && !approved
                  ? t("Getting fee…")
                  : opening
                    ? t("Opening position")
                    : t("Closing position"))
              : payUsdc
                ? t("Review USDC fee")
                : opening
                  ? t("Open position")
                  : t("Confirm close")}
          </button>
        )}
      </div>
    </TicketPanel>
  );
}

export function ResultDialog({
  review,
  result,
  market,
  chainId,
  deposit,
  close,
}: {
  review: Review;
  result: Execution;
  market: MarginMarket;
  chainId?: number;
  deposit: DepositProceeds;
  close: () => void;
}) {
  const opening = review.kind === "open";
  const info = opening ? review.quote : review.position;
  const pair = marginPair(market.network, info.side, info.instrument);
  const href = transactionExplorerUrl(chainId, result.hash);
  const proceeds = result.proceeds;
  return (
    <TicketPanel
      heading={opening ? t("Position opened") : t("Position closed")}
      close={close}
    >
      <div className="margin-dialog-content">
        {opening ? (
          <p>{t("Track your debt and health factor in Open positions.")}</p>
        ) : review.position.funding === "seal" ? (
          <p>{t("The remaining collateral went to your idle SEAL balance.")}</p>
        ) : (
          <div className="margin-between">
            <b>{t("Returned to wallet")}</b>
            {proceeds
              ? amount(market, proceeds, pair.collateral)
              : pair.collateral}
          </div>
        )}
        {href && (
          <a
            className="margin-text"
            href={href}
            rel="noreferrer"
            target="_blank"
          >
            {t("View transaction")}
            <ArrowUpRight size={16} />
          </a>
        )}
        {!!proceeds &&
          market.reserves[pair.collateral].settlement &&
          Object.hasOwn(ASSETS, pair.collateral) && (
            <button
              className="button primary full-width"
              onClick={() => {
                close();
                deposit(
                  pair.collateral as TokenSymbol,
                  decimalUnits(
                    proceeds,
                    market.reserves[pair.collateral].decimals,
                  ),
                );
              }}
            >
              {t("Move to SEAL")}
            </button>
          )}
        <button
          className={
            "button full-width " + (proceeds ? "secondary" : "primary")
          }
          onClick={close}
        >
          {t("Done")}
        </button>
      </div>
    </TicketPanel>
  );
}
