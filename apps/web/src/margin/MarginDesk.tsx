import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import type { MarginTarget } from "./MarginOverview";
import {
  ArrowRight,
  ArrowUpRight,
  Info,
  ArrowDownRight,
  LockKeyhole,
  Shield,
  Wallet,
} from "lucide-react";
import { en, say, t } from "../../../shared/i18n/core";
import {
  marginPair,
  type Instrument,
  type MarginFunding,
  type MarginSide,
} from "../../../shared/margin-markets";
import { normalizeAmountInput, parseAmount } from "../math";
import { decimalUnits } from "../number-format";
import { addressExplorerUrl } from "../transaction-explorer";
import { Terminal, TradeDetails } from "./Terminal";
import type { TokenSymbol } from "../assets";
import { TokenBadge } from "../components/TokenBadge";
import { TokenSelect } from "../components/TokenSelect";
import { assetKey } from "../swap-asset";
import { formatTokenAmount } from "../token-amount";
import Leverage, { leverageLabel } from "./Leverage";
import { PositionEditor } from "./PositionEditor";
import { marginDollars, positionValue } from "./valuation";
import {
  leverageScale,
  openProblem,
  openingLimits,
  projectExposure,
  quoteOpen,
  risk,
  type MarginMarket,
  type OpenQuote,
} from "./quotes";
import type { ConfirmGas } from "./sponsorship";
import type {
  DepositProceeds,
  Execution,
  MarginReview,
  Position,
  Review,
  Source,
} from "./orders";
import {
  amount,
  healthText,
  Outlook,
  priceText,
  ResultDialog,
  ReviewDialog,
  shortAddress,
  sourceName,
  title,
} from "./Details";
import "./margin.css";

type Props = {
  loop: boolean;
  target?: MarginTarget;
  market: MarginMarket;
  positions: Position[];
  sources: Source[];
  fees: Partial<Record<MarginFunding, bigint>>;
  hidden: boolean;
  canOpen: boolean;
  canConvert: boolean;
  owner?: string;
  needsWallet?: boolean;
  needsSeal?: boolean;
  busy?: boolean;
  progress?: string;
  loading?: boolean;
  checkingPositions?: boolean;
  failed?: boolean;
  incomplete?: boolean;
  sandbox?: boolean;
  chainId?: number;
  connect?: () => void;
  unlock?: () => void;
  refresh?: () => void;
  reviewClose: (position: Position) => Promise<Review>;
  canSponsor?: boolean;
  submit: (
    review: MarginReview,
    confirmGas?: ConfirmGas,
  ) => Promise<Execution | undefined>;
  deposit: DepositProceeds;
};

const sourceKey = (s: Source) =>
  assetKey(s.symbol as TokenSymbol, s.mode === "aave");

function collateralHint(
  pair: ReturnType<typeof marginPair>,
  source: Source,
  choices: Source[],
  sources: Source[],
  canConvert: boolean,
) {
  if (source.balance > 0n) {
    if (
      !canConvert ||
      source.funding !== "seal" ||
      source.symbol !== "ETH" ||
      source.mode !== "aave" ||
      !choices.some((s) => s.symbol === "ETH" && s.mode === "idle")
    )
      return;
    return (
      <>
        {t(
          "Aave interest can appear as a small separate deposit. We recommend converting to idle ETH first, then selecting it here.",
        )}
        <br />
        <strong>
          {t("Overview")} → {source.symbol} → {t("Stop earning")}
        </strong>
      </>
    );
  }
  const asset =
    pair.input === "WETH" &&
    choices.some((s) => s.symbol === "ETH") &&
    choices.some((s) => s.symbol === "WETH")
      ? t("ETH or WETH")
      : source.symbol;
  const requirement =
    pair.side === "long"
      ? t("You need {asset} as collateral to go long.", { asset })
      : t("You need {asset} as collateral to go short.", { asset });
  const holdsDebtToken = sources.some(
    (s) =>
      s.funding === source.funding && s.symbol === pair.debt && s.balance > 0n,
  );
  let detail = "";
  if (choices.some((s) => s.balance > 0n))
    detail = t("Select a funded SEAL position.");
  else if (source.funding === "wallet" && source.symbol === "WETH")
    detail = holdsDebtToken
      ? t("You can wrap ETH or swap {asset} for WETH.", { asset: pair.debt })
      : t("You can wrap ETH to get WETH.");
  else if (holdsDebtToken)
    detail = t("You borrow {asset} when you open this position.", {
      asset: pair.debt,
    });
  return [requirement, detail].filter(Boolean).join(" ");
}

type Estimate = {
  market: MarginMarket;
  side: MarginSide;
  value: bigint;
  leverage: number;
  quote?: OpenQuote;
  error?: string;
};

/** Never let a delayed RPC response enable a different ticket. */
function useQuote(
  market: MarginMarket,
  side: MarginSide,
  value: bigint,
  leverage: number,
  sandbox?: boolean,
) {
  const [estimate, setEstimate] = useState<Estimate>();
  const [last, setLast] = useState<OpenQuote>();
  // A click can request the exact quote immediately, including between the
  // last drag event and the end of the debounce. Share only identical requests.
  const requestQuote = useMemo(() => {
    let result: Promise<OpenQuote> | undefined;
    return () => (result ??= quoteOpen(market, side, value, leverage));
  }, [market, side, value, leverage]);
  useEffect(() => {
    if (!value || openProblem(market, side)) return;
    let current = true;
    const request = { market, side, value, leverage };
    const timer = window.setTimeout(
      () => {
        void requestQuote().then(
          (quote) => {
            if (current) {
              setEstimate({ ...request, quote });
              setLast(quote);
            }
          },
          (failure) => {
            if (!current) return;
            const error =
              failure instanceof Error &&
              failure.message ===
                "This exceeds Aave’s borrowing limit. Lower leverage."
                ? en("This exceeds Aave’s borrowing limit. Lower leverage.")
                : en(
                    "No quote for this amount. Check liquidity or try a different amount.",
                  );
            setEstimate({ ...request, error });
          },
        );
      },
      sandbox ? 100 : 220,
    );
    return () => {
      current = false;
      window.clearTimeout(timer);
    };
  }, [market, side, value, leverage, sandbox, requestQuote]);
  const exact =
    estimate?.market === market &&
    estimate.side === side &&
    estimate.value === value &&
    estimate.leverage === leverage
      ? estimate
      : undefined;
  return {
    ...exact,
    requestQuote,
    exposure:
      exact?.quote ??
      (value
        ? projectExposure(market, side, value, leverage, last)
        : undefined),
  };
}

export default function MarginDesk({
  loop,
  target,
  market: snapshot,
  sources,
  positions,
  fees,
  owner,
  canOpen,
  canConvert,
  needsWallet,
  needsSeal,
  connect,
  unlock,
  refresh,
  hidden,
  loading,
  checkingPositions,
  failed,
  incomplete,
  sandbox,
  chainId,
  reviewClose,
  submit,
  deposit,
  busy,
  progress,
  canSponsor,
}: Props) {
  const [side, setSide] = useState<MarginSide>(
    loop ? "loop" : target?.side === "short" ? "short" : "long",
  );
  const [instrument, setInstrument] = useState<Instrument>(
    target?.instrument ?? snapshot.instrument,
  );
  const focusPosition = useCallback((element: HTMLDivElement | null) => {
    if (!element) return;
    element.focus({ preventScroll: true });
    element.scrollIntoView({ block: "center" });
  }, []);
  const market = useMemo(
    () =>
      snapshot.reserves[instrument.base] && snapshot.reserves[instrument.quote]
        ? { ...snapshot, instrument }
        : snapshot,
    [snapshot, instrument],
  );
  const [funding, setFunding] = useState<MarginFunding>(
    target?.funding ?? "wallet",
  );
  const [selection, setSelection] = useState("");
  const [input, setInput] = useState("");
  const [leverage, setLeverage] = useState(200);
  const [review, setReview] = useState<Review>();
  const [editing, setEditing] = useState<string>();
  const [expired, setExpired] = useState(false);
  const [complete, setComplete] = useState<{
    review: Review;
    result: Execution;
  }>();
  const [working, setWorking] = useState(false);
  const [error, setError] = useState("");
  const pending = useRef(false);
  const pair = marginPair(market.network, side, market.instrument);
  const choices = sources
    .filter(
      (s) =>
        s.funding === funding &&
        (s.symbol === pair.input ||
          (pair.input === "WETH" && s.symbol === "ETH")),
    )
    .sort((a, b) =>
      a.balance > b.balance ? -1 : a.balance < b.balance ? 1 : 0,
    );
  const source = choices.find((s) => s.id === selection) ?? choices[0];
  const seal = funding === "seal";
  const symbol = source?.symbol ?? pair.input;
  const decimals = market.reserves[pair.input].decimals;
  let value = 0n;
  try {
    value = parseAmount(input, decimals);
  } catch {
    /* incomplete decimal */
  }
  const problem = openProblem(market, side);
  const insufficient = !!source && value > source.balance;
  const hint =
    !loop && !hidden && !problem && canOpen && source
      ? collateralHint(pair, source, choices, sources, canConvert)
      : undefined;
  const quoteable = canOpen && value > 0n && !problem;
  const estimate = useQuote(
    market,
    side,
    quoteable ? value : 0n,
    leverage,
    sandbox,
  );
  const quote = estimate?.quote;
  const waiting = !!busy || working;
  const openingFee = fees[funding];
  // On Base both screens buy bridged wstETH using the same OPEN action.
  // Recovery cannot tell which screen originated that position.
  const held = positions.filter((p) => {
    const pair = marginPair(market.network, p.side, p.instrument);
    return (
      (p.side === "loop") === loop ||
      (!market.network.stake &&
        pair.collateral === "wstETH" &&
        pair.debt === "WETH")
    );
  });
  const needAccount = seal && needsSeal;
  const positionCount = checkingPositions
    ? "…"
    : (failed || incomplete) && !held.length
      ? "—"
      : held.length;
  const limits = estimate.exposure && openingLimits(market, estimate.exposure);
  const healthWarning = t(
    "This exceeds Aave’s borrowing limit. Lower leverage.",
  );
  const highLeverage = t("Above 3×, losses and liquidation risk increase.");
  const advisory =
    leverage > 300
      ? highLeverage
      : limits && limits.minHealthFactor < 12n * 10n ** 17n
        ? t("Health factor below 1.20. Consider lowering leverage.")
        : undefined;
  const warning = failed
    ? t("Could not load Aave markets.")
    : !canOpen
      ? t("This deployment only supports closing positions.")
      : problem === "collateral"
        ? t("Aave gives {symbol} no borrowing power on this market.", {
            symbol: pair.collateral,
          })
        : problem
          ? t("Aave is not accepting new positions in this market.")
          : seal && !market.reserves[pair.collateral].settlement
            ? t("This collateral is only available with wallet funding.")
            : needAccount || needsWallet
              ? undefined
              : (!source || openingFee === undefined) && !loading
                ? t("Could not load this funding source.")
                : insufficient
                  ? t("Amount exceeds the available balance.")
                  : input && !value
                    ? t("Enter a valid amount.")
                    : estimate.error
                      ? say(estimate.error)
                      : limits && !limits.allowed
                        ? healthWarning
                        : undefined;

  // Keep the signed limits fixed in the review, even when a background refresh
  // moves the quote. The contract separately checks its chain-time deadline.
  useEffect(() => {
    setExpired(false);
    if (!review) return;
    const deadline =
      review.kind === "open"
        ? review.quote.order.deadline
        : review.order.deadline;
    const timer = window.setTimeout(
      () => setExpired(true),
      Math.max(0, Math.min(180_000, deadline * 1000 - Date.now())),
    );
    return () => window.clearTimeout(timer);
  }, [review, sandbox]);

  const intent = useRef(0);
  const [requesting, setRequesting] = useState(false);
  function resetReview() {
    intent.current++;
    setRequesting(false);
    setEditing(undefined);
    setReview(undefined);
  }
  useEffect(() => {
    intent.current++;
    setRequesting(false);
  }, [estimate.requestQuote, source?.id, owner, openingFee]);
  async function reviewOpen() {
    if (
      !source ||
      !quoteable ||
      openingFee === undefined ||
      warning ||
      insufficient
    )
      return;
    const id = ++intent.current;
    setError("");
    setRequesting(true);
    try {
      const exact =
        quote ?? (await estimate.requestQuote().catch(() => undefined));
      if (!exact || id !== intent.current) return;
      setReview({
        kind: "open",
        quote: exact,
        source,
        shares: source.sharesFor?.(exact.order.margin),
        closingBps: openingFee,
      });
    } catch {
      // A failed request is shown on the ticket by useQuote.
      if (id === intent.current)
        setError(
          en("Could not verify the SEAL balance. Refresh and try again."),
        );
    } finally {
      if (id === intent.current) setRequesting(false);
    }
  }
  async function close(position: Position) {
    if (pending.current) return;
    resetReview();
    setComplete(undefined);
    pending.current = true;
    setError("");
    setWorking(true);
    try {
      setReview(await reviewClose(position));
    } catch {
      setError(
        en("Could not quote this close. Check liquidity and try again."),
      );
    } finally {
      pending.current = false;
      setWorking(false);
    }
  }
  async function confirm(confirmGas?: ConfirmGas) {
    if (!review || pending.current || expired) return;
    pending.current = true;
    setWorking(true);
    setError("");
    try {
      const result = await submit(review, confirmGas);
      if (result) {
        if (review.kind === "open") setInput("");
        setComplete({ review, result });
      }
    } catch {
      setError(
        en(
          "The position changed or the transaction failed. Refresh and review again.",
        ),
      );
    } finally {
      setReview(undefined);
      setWorking(false);
      pending.current = false;
    }
  }
  const selectedPosition = held.find((p) => p.account === editing);
  const confirmation = selectedPosition ? (
    <PositionEditor
      key={selectedPosition.account}
      position={selectedPosition}
      fee={fees[selectedPosition.funding]}
      {...{ market, sources, hidden, chainId, progress, sandbox }}
      busy={waiting}
      unavailable={!!failed}
      close={() => setEditing(undefined)}
      submit={async (trade) => {
        if (pending.current) return;
        pending.current = true;
        setWorking(true);
        try {
          return await submit(trade);
        } finally {
          pending.current = false;
          setWorking(false);
        }
      }}
    />
  ) : review ? (
    <ReviewDialog
      {...{ review, market, owner, sandbox, expired }}
      progress={progress}
      busy={waiting}
      close={() => setReview(undefined)}
      confirm={confirm}
      canSponsor={canSponsor}
      walletUsdc={
        sources.find((s) => s.funding === "wallet" && s.symbol === "USDC")
          ?.balance
      }
    />
  ) : (
    complete && (
      <ResultDialog
        {...complete}
        {...{ market, chainId, deposit }}
        close={() => setComplete(undefined)}
      />
    )
  );
  const ticket = (
    <section
      className="margin-panel margin-ticket"
      onChangeCapture={resetReview}
      onClickCapture={resetReview}
    >
      {!loop && (
        <header className="mt-ticket-title">
          <b>{t("Market")}</b>
          <span>{t("Isolated")} · Aave V3</span>
        </header>
      )}
      {!loop && (
        <div
          className="margin-toggle margin-directions"
          role="group"
          aria-label={t("Direction")}
        >
          {(["long", "short"] as const).map((value) => (
            <button
              type="button"
              key={value}
              aria-pressed={side === value}
              onClick={() => {
                if (side === value) return;
                setSide(value);
                if (value === "long" && leverage < 110) setLeverage(110);
                setSelection("");
                setInput("");
                setError("");
              }}
            >
              {value === "long" ? (
                <ArrowUpRight size={16} />
              ) : (
                <ArrowDownRight size={16} />
              )}
              {title(value, pair.base)}
            </button>
          ))}
        </div>
      )}
      {loop && (
        <div className="margin-heading">
          <h2>{t("Looped yield")}</h2>
          <p>
            {pair.stake
              ? t(
                  "Stake WETH through Lido and borrow WETH against your wstETH on Aave.",
                )
              : t(
                  "Supply wstETH on Aave and borrow WETH to buy more wstETH on Base.",
                )}
          </p>
        </div>
      )}
      {!loop && (
        <p className="mt-direction">
          {side === "long"
            ? t("Borrow {debt} to buy {collateral}.", {
                debt: pair.debt,
                collateral: pair.collateral,
              })
            : t("Borrow {debt} and sell it for {collateral}.", {
                debt: pair.debt,
                collateral: pair.collateral,
              })}
        </p>
      )}
      <div className="margin-toggle" role="group" aria-label={t("Funding")}>
        {(["seal", "wallet"] as const).map((route) => (
          <button
            key={route}
            type="button"
            aria-pressed={funding === route}
            onClick={() => {
              if (funding !== route) {
                setFunding(route);
                setSelection("");
                setInput("");
                setError("");
              }
            }}
          >
            {route === "seal" ? <Shield size={16} /> : <Wallet size={16} />}
            {sourceName(route)}
          </button>
        ))}
      </div>
      <div className="margin-amount">
        <label htmlFor="margin-amount">{t("Amount")}</label>
        <div className="margin-between">
          <input
            id="margin-amount"
            aria-describedby={hint ? "margin-collateral-hint" : undefined}
            autoComplete="off"
            placeholder="0"
            inputMode="decimal"
            value={input}
            maxLength={48}
            onChange={(event) => {
              setInput(normalizeAmountInput(event.target.value));
              setError("");
              if (source) setSelection(source.id);
            }}
          />
          {seal && choices.length > 1 ? (
            <TokenSelect
              label={t("SEAL position")}
              value={sourceKey(source)}
              options={choices.map(sourceKey)}
              balances={Object.fromEntries(
                choices.map((s) => [
                  sourceKey(s),
                  hidden
                    ? "••••"
                    : formatTokenAmount(s.balance, decimals, s.symbol, "down"),
                ]),
              )}
              restFrom={choices.filter((s) => s.balance > 0n).length}
              onChange={(key) => {
                const next = choices.find((s) => sourceKey(s) === key);
                if (!next || next.id === source.id) return;
                setSelection(next.id);
                setError("");
                setReview(undefined);
              }}
            />
          ) : (
            <b className="margin-inline">
              <TokenBadge
                small
                symbol={symbol as TokenSymbol}
                earning={source?.mode === "aave"}
              />
              {symbol}
            </b>
          )}
        </div>
        <div className="margin-balance">
          <span>
            {t("Available")}{" "}
            {hidden
              ? "••••"
              : source
                ? amount(market, source.balance, symbol, "down")
                : "—"}
          </span>
          {!loop &&
            [25n, 50n, 75n].map((n) => (
              <button
                type="button"
                key={Number(n)}
                disabled={!source?.balance}
                onClick={() => {
                  setInput(decimalUnits((source.balance * n) / 100n, decimals));
                  setSelection(source.id);
                  setError("");
                }}
              >
                {Number(n)}%
              </button>
            ))}
          <button
            type="button"
            disabled={!source?.balance}
            onClick={() => {
              setInput(decimalUnits(source.balance, decimals));
              setSelection(source.id);
              setError("");
            }}
          >
            {t("Max")}
          </button>
        </div>
        {hint && (
          <p
            id="margin-collateral-hint"
            className="margin-collateral-hint"
            role="status"
          >
            <Info size={15} aria-hidden="true" />
            <span>{hint}</span>
          </p>
        )}
      </div>
      <Leverage
        scale={leverageScale(market, side)}
        value={leverage}
        short={side === "short"}
        change={(next) => {
          if (/^0*(?:\.0*)?$/.test(input)) {
            setInput("1");
            if (source) setSelection(source.id);
          }
          setLeverage(next);
          setReview(undefined);
          setError("");
        }}
      />
      {!loop && (
        <TradeDetails
          market={market}
          side={side}
          exposure={estimate.exposure}
          closingFee={openingFee}
        />
      )}
      <button
        type="button"
        className="button primary full-width"
        aria-busy={requesting}
        aria-describedby="margin-notice"
        disabled={
          waiting ||
          requesting ||
          !!warning ||
          (!needsWallet &&
            !needAccount &&
            (!quoteable || !source || openingFee === undefined))
        }
        onClick={needAccount ? unlock : needsWallet ? connect : reviewOpen}
      >
        {needAccount
          ? t("Open SEAL account")
          : needsWallet
            ? t("Connect wallet")
            : loop
              ? t("Review position")
              : side === "long"
                ? t("Review long · {symbol}", { symbol: pair.base })
                : t("Review short · {symbol}", { symbol: pair.base })}
        <ArrowRight size={17} />
      </button>
      <p
        id="margin-notice"
        className="margin-disclosure"
        role="status"
        data-reserve={healthWarning}
        data-advisory={highLeverage}
      >
        <span aria-hidden={!!(warning || advisory)}>
          {sandbox
            ? t("Sandbox only. No real funds move.")
            : canSponsor
              ? t("Positions are public. Choose ETH or USDC for gas at review.")
              : t(
                  "Positions are public. Your wallet pays gas for either funding source.",
                )}
        </span>
        {(warning || advisory) && (
          <span className="margin-warning">{warning ?? advisory}</span>
        )}
      </p>
    </section>
  );
  const positionList = (
    <section className="margin-panel margin-positions">
      {loop && (
        <h3>
          {t("Open positions")}{" "}
          <span className="margin-chip">{positionCount}</span>
        </h3>
      )}
      {error && (
        <p role="alert" className="margin-warning">
          {say(error)}
        </p>
      )}
      {(failed || incomplete) && (
        <p role="status" className="margin-warning">
          {t("Some balances or positions could not be read.")}{" "}
          <button className="margin-text" onClick={refresh}>
            {t("Retry")}
          </button>
        </p>
      )}
      {held.map((p) => {
        const tokens = marginPair(market.network, p.side, p.instrument);
        const { equity, pnl, leverage } = positionValue(market, p);
        const { price } = risk(
          market,
          p.side,
          p.collateral,
          p.debt,
          p.instrument,
        );
        const factor = Number(p.health) / 1e18;
        const liquidation =
          p.debt && factor
            ? p.side === "short"
              ? price * factor
              : price / factor
            : undefined;
        const href = chainId && addressExplorerUrl(chainId, p.account);
        return (
          <div
            className="margin-position"
            key={p.account}
            tabIndex={-1}
            ref={p.account === target?.account ? focusPosition : undefined}
          >
            <div>
              <b
                className={loop ? "" : p.side === "long" ? "mt-up" : "mt-down"}
              >
                {title(p.side, tokens.base)}
                {!loop && p.side !== "loop" && " / " + tokens.quote}
              </b>
              <small>
                {sourceName(p.funding)}
                {leverage !== undefined && (
                  <span>{leverageLabel(leverage)}</span>
                )}
                {href && (
                  <a
                    className="margin-text"
                    href={href}
                    target="_blank"
                    rel="noreferrer"
                  >
                    {shortAddress(p.account)} <ArrowUpRight size={12} />
                  </a>
                )}
              </small>
            </div>
            <div>
              <small>{t("Collateral")}</small>
              <b>
                {hidden
                  ? "••••"
                  : amount(market, p.collateral, tokens.collateral, "down")}
              </b>
            </div>
            <div>
              <small>{t("Debt")}</small>
              <b>
                {hidden ? "••••" : amount(market, p.debt, tokens.debt, "up")}
              </b>
            </div>
            <div>
              <small>{t("Equity")}</small>
              <b>{hidden ? "••••" : marginDollars(equity)}</b>
              <small
                title={
                  pnl === undefined
                    ? t("Historical prices or transactions are unavailable.")
                    : t(
                        "Equity minus net funding at historical prices. Excludes gas and future exit costs.",
                      )
                }
              >
                {t("P&L")}{" "}
                <b
                  className={
                    !hidden && pnl
                      ? pnl > 0n
                        ? "margin-positive"
                        : "margin-negative"
                      : ""
                  }
                >
                  {hidden ? "••••" : marginDollars(pnl, true)}
                </b>
              </small>
            </div>
            <div>
              <small>{t("Health factor")}</small>
              <b
                className={p.health < 12n * 10n ** 17n ? "margin-negative" : ""}
              >
                {healthText(p.health)}
              </b>
            </div>
            <div>
              <small>{t("Est. liquidation price")}</small>
              <b>{liquidation ? priceText(tokens.quote, liquidation) : "—"}</b>
            </div>
            <div className="margin-position-actions">
              {!needsWallet && canOpen && (sandbox || p.deployment?.open) && (
                <button
                  type="button"
                  className="button secondary"
                  disabled={waiting || requesting}
                  onClick={() => {
                    resetReview();
                    setComplete(undefined);
                    setError("");
                    setInput("");
                    setSelection("");
                    setInstrument(p.instrument);
                    setSide(!loop && p.side === "loop" ? "long" : p.side);
                    setEditing(p.account);
                  }}
                >
                  {t("Manage")}
                </button>
              )}
              <button
                className="button secondary"
                disabled={waiting || requesting}
                onClick={needsWallet ? connect : () => void close(p)}
              >
                {needsWallet ? t("Connect wallet") : t("Close position")}
              </button>
            </div>
          </div>
        );
      })}
      {checkingPositions && <p role="status">{t("Checking positions…")}</p>}
      {!checkingPositions &&
        !held.length &&
        !needsWallet &&
        !needsSeal &&
        !failed &&
        !incomplete && (
          <p>
            {loading
              ? t("Checking positions…")
              : t("No open positions in this market.")}
          </p>
        )}
      {(needsWallet || needsSeal) && (
        <div className="margin-inline margin-access">
          <LockKeyhole size={15} />
          {needsWallet && (
            <button
              className="margin-text"
              onClick={connect}
              disabled={waiting}
            >
              {t("Connect to see wallet positions")}
            </button>
          )}
          {needsSeal && (
            <button className="margin-text" onClick={unlock} disabled={waiting}>
              {t("Open SEAL to see shielded funding")}
            </button>
          )}
        </div>
      )}
    </section>
  );
  return (
    <div className={"margin-page" + (loop ? "" : " mt-page")}>
      {loop ? (
        <>
          <div className="margin-columns">
            {confirmation || ticket}
            <Outlook
              market={market}
              quote={estimate.exposure}
              pending={!!estimate.exposure && !quote}
              side={side}
              sandbox={sandbox}
              refresh={refresh}
              loading={loading}
            />
          </div>
          {positionList}
        </>
      ) : (
        <Terminal
          {...{ market, side, sandbox, refresh, loading }}
          ticket={confirmation || ticket}
          positions={positionList}
          count={positionCount}
          change={(next) => {
            if (
              waiting ||
              (next.base === pair.base && next.quote === pair.quote)
            )
              return;
            resetReview();
            setInstrument(next);
            setInput("");
            setSelection("");
            setError("");
          }}
        />
      )}
    </div>
  );
}
