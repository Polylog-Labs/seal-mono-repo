import { useEffect, useRef, useState } from "react";
import { ArrowUpRight } from "lucide-react";
import { t } from "../../../shared/i18n/core";
import { marginPair } from "../../../shared/margin-markets";
import { normalizeAmountInput, parseAmount } from "../math";
import { decimalUnits } from "../number-format";
import { transactionExplorerUrl } from "../transaction-explorer";
import { TokenBadge } from "../components/TokenBadge";
import type { TokenSymbol } from "../assets";
import {
  amount,
  healthText,
  Row,
  sourceMode,
  sourceName,
  title,
  TicketPanel,
} from "./Details";
import Leverage, { leverageLabel } from "./Leverage";
import {
  adjustmentAsset,
  debtLimit,
  leverageScale,
  quoteAdjustment,
  risk,
  type Adjustment,
  type MarginMarket,
} from "./quotes";
import { marginDollars, positionValue } from "./valuation";
import type { EditReview, Execution, Position, Source } from "./orders";

type Props = {
  market: MarginMarket;
  position: Position;
  sources: Source[];
  fee?: bigint;
  hidden: boolean;
  busy: boolean;
  unavailable: boolean;
  progress?: string;
  chainId?: number;
  sandbox?: boolean;
  close: () => void;
  submit: (review: EditReview) => Promise<Execution | undefined>;
};

function actionLabel(kind: Adjustment) {
  switch (kind) {
    case "add":
      return t("Add collateral");
    case "repay":
      return t("Repay debt");
    case "increase":
      return t("Increase leverage");
    case "reduce":
      return t("Reduce leverage");
  }
}

function reviewError(error: unknown) {
  switch (error instanceof Error && error.message) {
    case "Choose a higher target leverage.":
      return t("Choose a higher target leverage.");
    case "This exceeds Aave’s borrowing limit. Lower leverage.":
      return t("This exceeds Aave’s borrowing limit. Lower leverage.");
    case "This amount would not safely reduce leverage.":
      return t("This amount would not safely reduce leverage.");
    case "Could not verify the position’s Aave settings.":
      return t("Could not verify the position’s Aave settings.");
    default:
      return t(
        "No quote for this amount. Check liquidity or try a different amount.",
      );
  }
}

export function PositionEditor({
  market,
  position: p,
  sources,
  fee,
  busy,
  unavailable,
  progress,
  hidden,
  sandbox,
  chainId,
  submit,
  close,
}: Props) {
  const pair = marginPair(market.network, p.side, p.instrument);
  const current = positionValue(market, p);
  const scale = leverageScale(
    { ...market, instrument: p.instrument },
    p.side,
    p.eModeCategory,
  );
  const [kind, setKind] = useState<Adjustment>("add");
  const [selection, setSelection] = useState("");
  const [input, setInput] = useState("");
  const [target, setTarget] = useState(() =>
    Math.min(
      scale,
      Math.max((current.leverage ?? 100) + 25, p.side === "short" ? 100 : 110),
    ),
  );
  const [review, setReview] = useState<{
    trade: EditReview;
    market: MarginMarket;
  }>();
  const [result, setResult] = useState<Execution>();
  const [error, setError] = useState("");
  const [expired, setExpired] = useState(false);
  const [pending, setPending] = useState(false);
  const sending = useRef(false);
  const locked = pending || busy;
  const reduce = kind === "reduce";
  const repay = kind === "repay";
  const asset = adjustmentAsset(market, p, kind);
  const choices = sources
    .filter(
      (s) =>
        s.funding === p.funding &&
        (s.symbol === asset ||
          (p.funding === "seal" && asset === "WETH" && s.symbol === "ETH")),
    )
    .sort((a, b) =>
      a.balance > b.balance ? -1 : a.balance < b.balance ? 1 : 0,
    );
  const source = reduce
    ? undefined
    : selection
      ? choices.find((s) => s.id === selection)
      : choices[0];
  const symbol = source?.symbol ?? asset;
  const decimals = market.reserves[asset].decimals;
  const available = reduce ? p.debt : (source?.balance ?? 0n);
  const repaymentCap = debtLimit(p.debt);
  const max = repay && available > repaymentCap ? repaymentCap : available;
  let value = 0n;
  try {
    value = parseAmount(input, decimals);
  } catch {
    /* incomplete amount */
  }
  function inputWarning() {
    if (unavailable || (reduce && fee === undefined))
      return t("Refresh markets");
    if (
      repay &&
      p.funding === "seal" &&
      !market.reserves[asset].settlement &&
      !source
    )
      return t(
        "SEAL does not support {asset} on this network. Use Reduce leverage to repay from collateral.",
        { asset },
      );
    if (!reduce && !source) return t("Could not load this funding source.");
    if (reduce && value >= p.debt)
      return t("To repay all debt from collateral, close the position.");
    if (repay && value > repaymentCap)
      return t("Amount exceeds the outstanding debt.");
    if (value > available) return t("Amount exceeds the available balance.");
    if (input && !value) return t("Enter a valid amount.");
    if (kind === "increase" && target <= (current.leverage ?? 0))
      return t("Choose a higher target leverage.");
  }
  const warning = inputWarning();
  function setFraction(percent: number) {
    // Include the small interest allowance only when repaying the full debt.
    const basis = repay && percent < 100 && max > p.debt ? p.debt : max;
    change(decimalUnits((basis * BigInt(percent)) / 100n, decimals));
  }
  const subtitle =
    title(p.side, pair.base) +
    (p.side === "loop" ? " · " + pair.base : "") +
    " / " +
    pair.quote +
    " · " +
    sourceName(p.funding);
  function change(next: string) {
    setInput(next);
    if (source) setSelection(source.id);
    setError("");
  }
  useEffect(() => {
    if (!review) return;
    const timer = window.setTimeout(
      () => setExpired(true),
      Math.max(
        0,
        Math.min(180_000, review.trade.order.deadline * 1000 - Date.now()),
      ),
    );
    return () => window.clearTimeout(timer);
  }, [review]);

  async function prepare() {
    if (locked || warning || !value || sending.current) return;
    sending.current = true;
    setPending(true);
    setError("");
    try {
      const quote = await quoteAdjustment(
        market,
        p,
        kind,
        value,
        fee ?? 0n,
        target,
      );
      const trade: EditReview = {
        ...quote,
        kind: "edit",
        adjustment: kind,
        position: p,
        source,
        shares: source?.sharesFor?.(value),
      };
      setExpired(false);
      setReview({ market, trade });
    } catch (reason) {
      setError(reviewError(reason));
    } finally {
      sending.current = false;
      setPending(false);
    }
  }
  async function confirm(trade: EditReview) {
    if (
      sending.current ||
      locked ||
      unavailable ||
      expired ||
      trade.position.nonce !== p.nonce
    )
      return;
    sending.current = true;
    setPending(true);
    try {
      const done = await submit(trade);
      if (done) {
        setResult(done);
        return;
      }
    } catch {
      /* A rejected wallet prompt also returns to a fresh review. */
    } finally {
      sending.current = false;
      setPending(false);
    }
    setReview(undefined);
    setError(
      t(
        "The position changed or the transaction failed. Refresh and review again.",
      ),
    );
  }
  if (result) {
    const href = transactionExplorerUrl(chainId, result.hash);
    return (
      <TicketPanel heading={t("Position updated")} close={close}>
        <div className="margin-dialog-content">
          <p>{subtitle}</p>
          <p>{actionLabel(kind)}</p>
          {reduce && p.funding === "seal" && (
            <p>
              {t("The remaining collateral went to your idle SEAL balance.")}
            </p>
          )}
          {!!result.proceeds && (
            <div className="margin-between">
              <b>{t("Returned to wallet")}</b>
              {hidden
                ? "••••"
                : amount(market, result.proceeds, pair.collateral)}
            </div>
          )}
          {href && (
            <a
              className="margin-text"
              href={href}
              target="_blank"
              rel="noreferrer"
            >
              {t("View transaction")}
              <ArrowUpRight size={16} />
            </a>
          )}
          <button className="button primary full-width" onClick={close}>
            {t("Done")}
          </button>
        </div>
      </TicketPanel>
    );
  }
  if (review) {
    const { trade, market: snapshot } = review;
    const { order, position, collateral, debt } = trade;
    const before = positionValue(snapshot, position);
    const after = positionValue(snapshot, { ...position, collateral, debt });
    const { health } = risk(
      snapshot,
      position.side,
      collateral,
      debt,
      position.instrument,
      position.eModeCategory,
    );
    const stale = unavailable || expired || position.nonce !== p.nonce;
    const multiple = (n?: number) => (n === undefined ? "—" : leverageLabel(n));
    return (
      <TicketPanel
        heading={actionLabel(kind)}
        subtitle={subtitle}
        busy={locked}
        close={() => setReview(undefined)}
      >
        <div className="margin-dialog-content margin-editor">
          <dl>
            <Row
              label={
                "margin" in order
                  ? sourceMode(trade.source!)
                  : t("Repay from collateral")
              }
            >
              {amount(
                snapshot,
                "margin" in order ? order.margin : order.flashAmount,
                trade.source?.symbol ?? pair.debt,
                "up",
              )}
            </Row>
            <Row label={t("Leverage")}>
              {multiple(before.leverage)} → {multiple(after.leverage)}
            </Row>
            <Row label={t("Collateral")}>
              {hidden
                ? "••••"
                : amount(snapshot, collateral, pair.collateral, "down")}
            </Row>
            <Row label={t("Debt")}>
              {hidden ? "••••" : amount(snapshot, debt, pair.debt, "up")}
            </Row>
            <Row label={t("Equity")}>
              {hidden ? "••••" : marginDollars(after.equity)}
            </Row>
            <Row label={t("Health factor")}>
              {healthText(position.health)} →{" "}
              {!debt
                ? "∞"
                : position.eModeCategory === undefined
                  ? "—"
                  : healthText(health)}
            </Row>
            {"minHealthFactor" in order && (
              <Row label={t("Minimum health factor")}>
                {healthText(order.minHealthFactor)}
              </Row>
            )}
            {"margin" in order && "maxDebt" in order && (
              <Row label={t("Maximum new debt")}>
                {amount(snapshot, order.maxDebt, pair.debt, "up")}
              </Row>
            )}
            {"withdrawAmount" in order && (
              <>
                <Row label={t("Collateral withdrawn")}>
                  {amount(
                    snapshot,
                    order.withdrawAmount,
                    pair.collateral,
                    "up",
                  )}
                </Row>
                <Row label={t("Maximum swap cost")}>
                  {amount(snapshot, order.maxSwapInput, pair.collateral, "up")}
                </Row>
                <Row label={t("Maximum closing fee")}>
                  {amount(
                    snapshot,
                    order.maxProtocolFee,
                    pair.collateral,
                    "up",
                  )}
                </Row>
                {trade.proceeds !== undefined && (
                  <Row label={t("Estimated payout")}>
                    {amount(snapshot, trade.proceeds, pair.collateral, "down")}
                  </Row>
                )}
                <Row label={t("You receive at least")}>
                  {decimalUnits(
                    order.minAssetsOut,
                    snapshot.reserves[pair.collateral].decimals,
                  )}{" "}
                  {pair.collateral}
                </Row>
              </>
            )}
          </dl>
          {repay && "margin" in order && order.margin > position.debt && (
            <p>
              {t(
                "The maximum includes a small allowance for accrued interest. Any excess is returned to you.",
              )}
            </p>
          )}
          {reduce && (
            <p>
              {position.funding === "seal"
                ? t("Unused collateral returns to your idle SEAL balance.")
                : t("Unused collateral returns to your wallet.")}
            </p>
          )}
          <p>
            {sandbox
              ? t("Demo funds only.")
              : t(
                  "Positions are public. Your wallet pays gas for either funding source.",
                )}
          </p>
          {stale && (
            <p role="alert" className="margin-warning">
              {unavailable
                ? t("Refresh markets")
                : position.nonce !== p.nonce
                  ? t("The position changed. Review it again.")
                  : t("This quote expired. Review the position again.")}
            </p>
          )}
          {locked && progress && <p role="status">{progress}</p>}
          <button
            className="button primary full-width"
            disabled={locked || stale}
            onClick={() => void confirm(trade)}
          >
            {locked ? t("Processing…") : t("Confirm changes")}
          </button>
        </div>
      </TicketPanel>
    );
  }
  return (
    <TicketPanel
      heading={t("Manage position")}
      subtitle={subtitle}
      busy={locked}
      close={close}
    >
      <div className="margin-dialog-content margin-editor">
        <div className="margin-toggle">
          {(["add", "repay", "increase", "reduce"] as const).map((option) => (
            <button
              type="button"
              key={option}
              aria-pressed={kind === option}
              disabled={
                locked ||
                (!p.debt && (option === "repay" || option === "reduce"))
              }
              onClick={() => {
                setKind(option);
                setInput("");
                setSelection("");
                setError("");
              }}
            >
              {actionLabel(option)}
            </button>
          ))}
        </div>
        <p>
          {reduce
            ? t(
                "Sell part of your collateral to repay debt and keep the position open.",
              )
            : kind === "increase"
              ? t(
                  "Add funds and set a higher target leverage for the whole position.",
                )
              : repay
                ? t("Repay debt with {asset} from your funding source.", {
                    asset: symbol,
                  })
                : t("Supply more {asset} without borrowing more.", {
                    asset: symbol,
                  })}
        </p>
        {!reduce && choices.length > 1 && (
          <select
            aria-label={t("SEAL position")}
            value={source?.id ?? ""}
            disabled={locked}
            onChange={(event) => {
              setSelection(event.target.value);
              setInput("");
              setError("");
            }}
          >
            {choices.map((s) => (
              <option key={s.id} value={s.id}>
                {sourceMode(s)}
              </option>
            ))}
          </select>
        )}
        <div className="margin-amount">
          <label htmlFor="margin-amount">
            {reduce
              ? t("Debt to repay")
              : repay
                ? t("Maximum repayment")
                : t("Amount")}
          </label>
          <div className="margin-between">
            <input
              id="margin-amount"
              autoComplete="off"
              disabled={locked}
              inputMode="decimal"
              maxLength={48}
              value={input}
              placeholder="0"
              onChange={(event) =>
                change(normalizeAmountInput(event.target.value))
              }
            />
            <b className="margin-inline">
              <TokenBadge
                small
                symbol={symbol as TokenSymbol}
                earning={source?.mode === "aave"}
              />
              {symbol}
            </b>
          </div>
          <div className="margin-balance">
            <span>
              {reduce ? t("Debt") : t("Available")}{" "}
              {hidden ? "••••" : amount(market, available, symbol, "down")}
            </span>
            {(reduce ? [25, 50, 75] : [25, 50, 75, 100]).map((n) => (
              <button
                type="button"
                key={n}
                disabled={locked || !max}
                onClick={() => setFraction(n)}
              >
                {n === 100 ? t("Max") : n + "%"}
              </button>
            ))}
          </div>
        </div>
        {kind === "increase" && (
          <Leverage
            disabled={locked}
            short={p.side === "short"}
            scale={scale}
            value={target}
            change={(n) => {
              setTarget(n);
              setError("");
            }}
          />
        )}
        <dl>
          {repay && (
            <Row label={t("Debt")}>
              {hidden ? "••••" : amount(market, p.debt, pair.debt, "up")}
            </Row>
          )}
          <Row label={t("Current leverage")}>
            {current.leverage === undefined
              ? "—"
              : leverageLabel(current.leverage)}
          </Row>
          <Row label={t("Health factor")}>{healthText(p.health)}</Row>
        </dl>
        {(error || warning) && (
          <p className="margin-warning" role="alert">
            {error || warning}
          </p>
        )}
        <button
          className="button primary full-width"
          disabled={locked || !!warning || value <= 0n}
          onClick={() => void prepare()}
        >
          {pending ? t("Loading…") : t("Review changes")}
        </button>
      </div>
    </TicketPanel>
  );
}
