import { popupType } from "../../../shared/apple-webkit";
import { useEffect, useRef, useState, type ReactNode } from "react";
import { SlidersHorizontal, TrendingUp } from "lucide-react";
import type { Config, TokenSymbol } from "../types";
import { money, units, normalizeAmountInput, parseAmount } from "../math";
import { networkName } from "../network";
import { SwapAmountCards, SwapPrivacyNote, SwapQuoteRefresh } from "./SwapForm";
import {
  expiryInMinutes,
  orderExpiryFromMinutes,
  type OrderExpiry,
} from "./OrderExpiryField";
import { SwapSettingsPopover } from "./SwapSettingsPopover";
import { useSwapRefresh } from "../use-swap-refresh";
import { useUsdPrices } from "../prices";
import { readSwapEstimate } from "../swap-estimate";
import { formatSwapAmount, maxPoolSwapAmount } from "../swap-amount";
import { formatUnits } from "ethers/utils";
import { SwapTicket } from "./SwapTicket";
import { canEarn } from "../swap-asset";
import { useEarnOnSwap } from "../use-earn-preference";
import { LimitPricePanel } from "./trade/LimitPricePanel";
import { ExpiryChips } from "./trade/ExpiryChips";
import { MarketPanel, MarketToggle } from "./trade/MarketPanel";
import { inputNumber, type Book } from "./trade/order-book";
import "./trade/trade.css";
// The Private quotes list uses the send card's choice rows.
import "./receive-addresses.css";
import {
  SWAP_QUOTE_DEBOUNCE_MS,
  defaultSlippage,
  parseSlippageBps,
} from "../slippage";
import { en, say, t } from "../../../shared/i18n/core";

/** A market maker's private quote: what it pays over the market swap, in basis points. */
export interface PrivateQuoteMaker {
  name: string;
  improvementBps: number;
}

export interface SwapDraft {
  kind?: "market" | "limit" | "rfq";
  /** The private quote chosen on the Private quotes tab. */
  maker?: PrivateQuoteMaker;
  minimum?: string;
  expiryMinutes?: string;
  source: TokenSymbol;
  destination: TokenSymbol;
  amount: string;
  slippage?: string;
  estimate?: { assetsOut: string; at: number };
  /** Sell the yield-bearing version of `source`; plain when false. */
  sourceEarning?: boolean;
  /** Receive the yield-bearing version of `destination`; plain by default. */
  destinationEarning?: boolean;
}

export function SwapPage({
  config,
  open,
  disabled,
  balances,
  marketAvailable = true,
  initialDraft,
  book,
  orders,
  ordersCount = 0,
  privateQuotes,
}: {
  /** The Private quotes tab, where makers quote the ticket's amount; absent, no tab. */
  privateQuotes?: { makers: readonly PrivateQuoteMaker[]; note: string };
  config: Config;
  open: (draft: SwapDraft) => void;
  disabled: boolean;
  marketAvailable?: boolean;
  balances?: Partial<Record<TokenSymbol, string>>;
  /** The order under review, when returning to the page while it waits. */
  initialDraft?: SwapDraft;
  /** Open orders for the selected pair, priced in the buy asset per sell asset. */
  book?: (
    base: TokenSymbol,
    quote: TokenSymbol,
    market: number | undefined,
  ) => { book: Book; note?: string };
  /** The account's orders, shown under the book when the market panel is open. */
  orders?: ReactNode;
  ordersCount?: number;
}) {
  const tokens = [...new Set(config.tokens.map((t) => t.symbol))];
  // Received assets earn yield unless turned off in swap settings.
  const [earnYield, setEarnYield] = useEarnOnSwap();
  const [sourceKey, setSourceKey] = useState<TokenSymbol>(
    initialDraft?.source ?? (tokens.includes("USDC") ? "USDC" : tokens[0]),
  );
  const [destinationKey, setDestinationKey] = useState<TokenSymbol>(
    () =>
      initialDraft?.destination ??
      tokens.find((t) => t !== sourceKey) ??
      tokens[0],
  );
  const source = sourceKey;
  const destination = destinationKey;
  // The ticket opens on Swap; Limit is one click away. Where Swap can't be used, on Limit.
  const [kind, setKind] = useState<"market" | "limit" | "rfq">(
    initialDraft?.kind === "rfq" && !privateQuotes
      ? "market"
      : (initialDraft?.kind ?? (marketAvailable ? "market" : "limit")),
  );
  const limitMode = kind === "limit";
  const rfqMode = kind === "rfq";
  /** The makers' answers to "Get best quote", for the fields they were asked about. */
  const [offers, setOffers] = useState<{
    fields: string;
    list: { maker: PrivateQuoteMaker; assetsOut: bigint }[];
    picked: string;
  }>();
  const [asking, setAsking] = useState(false);
  const sourceDecimals = config.tokens.find(
    (t) => t.symbol === source,
  )!.decimals;
  const destinationDecimals = config.tokens.find(
    (t) => t.symbol === destination,
  )!.decimals;
  const [minimum, setMinimum] = useState(initialDraft?.minimum ?? "");
  const [limitPrice, setLimitPrice] = useState(() => {
    const rate = Number(initialDraft?.minimum) / Number(initialDraft?.amount);
    return rate > 0 && Number.isFinite(rate) ? inputNumber(rate, 12) : "";
  });
  const [priceEdited, setPriceEdited] = useState(
    Boolean(initialDraft?.minimum),
  );
  const [showMarket, setShowMarket] = useState(false);
  // A newly placed order opens the panel so it can be seen and managed.
  const seenOrders = useRef(ordersCount);
  useEffect(() => {
    if (ordersCount > seenOrders.current) setShowMarket(true);
    seenOrders.current = ordersCount;
  }, [ordersCount]);
  const [expiry, setExpiry] = useState<OrderExpiry>(
    initialDraft?.expiryMinutes
      ? orderExpiryFromMinutes(initialDraft.expiryMinutes)
      : { amount: "30", unit: "Minutes" },
  );
  const expiryMinutes = expiryInMinutes(expiry);
  const limitAvailable = Boolean(config.preview || config.walletDeployment);
  const [amount, setAmount] = useState(initialDraft?.amount ?? "");
  // The pair's default until the person sets their own (`defaultSlippage`).
  const [ownSlippage, setSlippage] = useState(initialDraft?.slippage);
  const slippage =
    ownSlippage ??
    defaultSlippage(source, destination, rfqMode ? "rfq" : "market");
  const [settings, setSettings] = useState(false);
  const settingsTrigger = useRef<HTMLButtonElement>(null);
  const [quoting, setQuoting] = useState(false);
  const pending = useRef<AbortController | undefined>(undefined);
  const { prices } = useUsdPrices(true, config);
  const marketPrice =
    prices[source] && prices[destination] && prices[destination]!.usd > 0
      ? prices[source]!.usd / prices[destination]!.usd
      : undefined;
  const applyLimit = (nextAmount: string, nextPrice: string) => {
    const product = Number(nextAmount) * Number(nextPrice);
    setMinimum(product > 0 ? inputNumber(product, destinationDecimals) : "");
  };
  // Follow the market until the price is edited, as a limit ticket should.
  useEffect(() => {
    if (!limitMode || priceEdited || !marketPrice) return;
    const next = inputNumber(marketPrice, 12);
    setLimitPrice(next);
    applyLimit(amount, next);
  }, [limitMode, priceEdited, marketPrice, source, destination]);
  const changePrice = (next: string) => {
    setPriceEdited(true);
    setLimitPrice(next);
    applyLimit(amount, next);
  };
  const resetPair = () => {
    setAmount("");
    setMinimum("");
    setLimitPrice("");
    setPriceEdited(false);
  };
  const stablePair = [source, destination].every(
    (symbol) =>
      config.tokens.find((token) => token.symbol === symbol)?.stablecoin,
  );
  let maximum: string | undefined;
  try {
    const balance = parseAmount(balances?.[sourceKey] ?? "", sourceDecimals);
    // Live fills charge the solver, so MAX is the whole balance. Sandbox example rates
    // are charged on top, as the demo swap does.
    const sandboxBps = stablePair
      ? config.protocolFees?.stableSwapBps
      : config.protocolFees?.otherSwapBps;
    if (balance > 0n)
      maximum = formatUnits(
        maxPoolSwapAmount(balance, sandboxBps ?? 0),
        sourceDecimals,
      );
  } catch {
    /* A missing balance is not spendable. */
  }
  const [estimate, setEstimate] = useState<{
    fields: string;
    output?: string;
    outputValue?: number;
    simulated?: boolean;
    assetsOut?: string;
    at?: number;
    error?: string;
  }>();
  const fields = `${source}:${destination}:${amount}`;
  let sellUnits: bigint | undefined;
  try {
    sellUnits = parseAmount(amount, sourceDecimals);
  } catch {
    /* Incomplete input is not a reviewable amount. */
  }
  const valid =
    source !== destination &&
    sellUnits !== undefined &&
    (limitMode || parseSlippageBps(slippage) !== undefined);
  const marketQuoteEnabled =
    !limitMode &&
    !rfqMode &&
    valid &&
    !disabled &&
    marketAvailable &&
    !config.walletDeployment;
  /** Asks every maker for the ticket's amount: each quotes over the market swap. */
  async function askMakers() {
    if (!privateQuotes || sellUnits === undefined || !valid) return;
    setAsking(true);
    try {
      const market = await readSwapEstimate(
        config,
        source,
        destination,
        sellUnits,
        new AbortController().signal,
        parseSlippageBps(slippage),
      );
      const list = privateQuotes.makers
        .map((maker) => ({
          maker,
          assetsOut:
            (market.assetsOut * BigInt(10_000 + maker.improvementBps)) /
            10_000n,
        }))
        .sort((a, b) => (b.assetsOut > a.assetsOut ? 1 : -1));
      setOffers({ fields, list, picked: list[0]?.maker.name ?? "" });
    } catch (error) {
      setOffers(undefined);
      setEstimate({
        fields,
        error:
          error instanceof Error
            ? error.message
            : en("Makers could not quote. Try again."),
      });
    } finally {
      setAsking(false);
    }
  }
  useEffect(() => {
    pending.current?.abort();
    setQuoting(marketQuoteEnabled);
    if (!marketQuoteEnabled) return;
    const timer = setTimeout(() => void getQuote(), SWAP_QUOTE_DEBOUNCE_MS);
    return () => {
      clearTimeout(timer);
      pending.current?.abort();
    };
  }, [fields, config, marketQuoteEnabled]);
  async function getQuote() {
    if (!marketQuoteEnabled || sellUnits === undefined) {
      setQuoting(false);
      return;
    }
    pending.current?.abort();
    const controller = new AbortController();
    pending.current = controller;
    setQuoting(true);
    try {
      const quote = await readSwapEstimate(
        config,
        source,
        destination,
        sellUnits,
        controller.signal,
        parseSlippageBps(slippage),
      );
      if (controller.signal.aborted) return;
      setEstimate({
        fields,
        assetsOut: quote.assetsOut.toString(),
        at: Date.now(),
        outputValue: units(quote.assetsOut, destinationDecimals),
        output: formatSwapAmount(
          quote.assetsOut,
          destinationDecimals,
          destination,
          "nearest",
        ),
        simulated: quote.simulated,
      });
    } catch (error) {
      if (!controller.signal.aborted)
        setEstimate({
          fields,
          error:
            error instanceof Error
              ? error.message
              : en("Quote unavailable. Try again in the review."),
        });
    } finally {
      if (!controller.signal.aborted) setQuoting(false);
    }
  }
  let minimumValue = NaN;
  if (limitMode) {
    try {
      minimumValue = units(
        parseAmount(minimum, destinationDecimals),
        destinationDecimals,
      );
    } catch {
      /* Incomplete buy amount. */
    }
  }
  const limitValid =
    minimumValue > 0 &&
    Number.isSafeInteger(expiryMinutes * 60) &&
    expiryMinutes > 0;
  const rfqOffers = rfqMode && offers?.fields === fields ? offers : undefined;
  const pickedOffer = rfqOffers?.list.find(
    (offer) => offer.maker.name === rfqOffers.picked,
  );
  const quote = rfqMode
    ? pickedOffer && {
        fields,
        assetsOut: pickedOffer.assetsOut.toString(),
        at: Date.now(),
        outputValue: units(pickedOffer.assetsOut, destinationDecimals),
        output: formatSwapAmount(
          pickedOffer.assetsOut,
          destinationDecimals,
          destination,
          "nearest",
        ),
        simulated: true,
        error: undefined,
      }
    : !limitMode && estimate?.fields === fields
      ? estimate
      : undefined;
  const quoteError =
    rfqMode && estimate?.fields === fields ? estimate.error : quote?.error;
  const refreshIn = useSwapRefresh(
    marketQuoteEnabled && Boolean(quote),
    quoting,
    () => void getQuote(),
  );
  const inputValue = Number(amount);
  const outputValue = quote?.outputValue ?? NaN;
  const exchangeRate =
    inputValue > 0 && outputValue > 0 ? inputValue / outputValue : undefined;
  const usd = (value: number, symbol: TokenSymbol) =>
    Number.isFinite(value) && prices[symbol]
      ? money(value * prices[symbol]!.usd)
      : undefined;
  // The book shows resting limit orders. A market swap is filled by solvers
  // against outside liquidity, not against these, so it is a limit-only view.
  const marketData =
    limitMode && showMarket && book
      ? book(source, destination, marketPrice)
      : undefined;
  return (
    <SwapTicket
      orders={orders}
      mode={
        <div
          className="swap-order-tabs"
          role="group"
          aria-label={t("Order type")}
        >
          <button
            type="button"
            aria-pressed={kind === "market"}
            disabled={disabled || !marketAvailable}
            title={
              !marketAvailable
                ? config.walletDeployment
                  ? t("Connect a wallet to check instant swap availability")
                  : t("Market swaps are unavailable on this deployment")
                : undefined
            }
            onClick={() => setKind("market")}
          >
            {t("Swap")}
          </button>
          <button
            type="button"
            aria-pressed={kind === "limit"}
            disabled={disabled}
            onClick={() => {
              setSettings(false);
              setKind("limit");
            }}
          >
            {t("Limit")}
          </button>
          {privateQuotes && (
            <button
              type="button"
              aria-pressed={kind === "rfq"}
              disabled={disabled}
              onClick={() => {
                setSettings(false);
                setKind("rfq");
              }}
            >
              {t("Private quotes")}
            </button>
          )}
        </div>
      }
      market={
        showMarket && marketData ? (
          <MarketPanel
            base={source}
            quote={destination}
            price={marketPrice}
            book={marketData.book}
            note={marketData.note}
            onPrice={
              disabled
                ? undefined
                : (price) => {
                    setKind("limit");
                    changePrice(inputNumber(price, 12));
                  }
            }
          />
        ) : undefined
      }
      controls={
        <>
          {!limitMode && !rfqMode && (
            <SwapQuoteRefresh
              seconds={refreshIn}
              refreshing={quoting}
              disabled={!marketQuoteEnabled || quoting}
              refresh={() => void getQuote()}
            />
          )}
          <button
            ref={settingsTrigger}
            type="button"
            className="swap-settings-toggle"
            aria-label={t("Swap settings")}
            aria-haspopup={popupType("dialog")}
            aria-expanded={settings}
            onClick={() => setSettings(!settings)}
          >
            <SlidersHorizontal size={20} />
          </button>
          {settings && (
            <SwapSettingsPopover
              anchor={settingsTrigger}
              value={slippage}
              onChange={setSlippage}
              disabled={disabled}
              close={() => setSettings(false)}
              slippage={!limitMode}
              earn={{ value: earnYield, onChange: setEarnYield }}
            />
          )}
          {book && limitMode && (
            <MarketToggle
              open={showMarket}
              toggle={() => setShowMarket(!showMarket)}
              orders={ordersCount}
              icon={<TrendingUp size={20} />}
            />
          )}
        </>
      }
    >
      {limitMode && (
        <LimitPricePanel
          source={source}
          destination={destination}
          price={limitPrice}
          market={marketPrice}
          onPrice={changePrice}
          disabled={disabled}
        />
      )}
      <SwapAmountCards
        network={networkName(config)}
        source={sourceKey}
        destination={destinationKey}
        sources={tokens}
        destinations={tokens.filter((t) => t !== source)}
        amount={amount}
        onAmount={(value) => {
          const next = normalizeAmountInput(value);
          setAmount(next);
          if (limitMode && limitPrice) applyLimit(next, limitPrice);
        }}
        onSource={(value) => {
          setSourceKey(value);
          if (value === destination) setDestinationKey(sourceKey);
          resetPair();
        }}
        onDestination={(value) => {
          setDestinationKey(value);
          resetPair();
        }}
        onReverse={() => {
          setSourceKey(destinationKey);
          setDestinationKey(sourceKey);
          resetPair();
        }}
        balance={balances?.[sourceKey]}
        onMax={
          maximum === undefined
            ? undefined
            : () => {
                setAmount(maximum!);
                if (limitMode && limitPrice) applyLimit(maximum!, limitPrice);
              }
        }
        balances={balances}
        prices={prices}
        output={limitMode ? minimum : quote?.output}
        onOutputAmount={
          limitMode
            ? (value) => {
                const next = normalizeAmountInput(value);
                setMinimum(next);
                const rate = Number(next) / Number(amount);
                if (rate > 0 && Number.isFinite(rate)) {
                  setPriceEdited(true);
                  setLimitPrice(inputNumber(rate, 12));
                }
              }
            : undefined
        }
        outputLoading={(quoting || asking) && !quote?.output}
        inputUsd={usd(inputValue, source)}
        outputUsd={usd(limitMode ? minimumValue : outputValue, destination)}
        outputNote={
          earnYield && canEarn(destination)
            ? limitMode
              ? t("At your limit or better · earns yield")
              : t("Earns yield on Aave")
            : limitMode
              ? t("At your limit price or better")
              : rfqMode
                ? t("Maker’s quote")
                : quote?.simulated
                  ? t("Demo estimate")
                  : t("Estimated output")
        }
        disabled={disabled}
      />
      {limitMode ? (
        <div className="limit-order-fields">
          <ExpiryChips
            value={expiry}
            onChange={setExpiry}
            disabled={disabled}
          />
          <p className="fine-print">
            {limitAvailable
              ? t(
                  "Fills in full at your limit price or better. Funds remain available until execution.",
                )
              : t("Limit order placement is unavailable on this deployment.")}
          </p>
        </div>
      ) : rfqMode ? (
        <div className="private-quotes" aria-live="polite">
          {rfqOffers ? (
            <fieldset className="send-choice private-quote-list">
              <legend>{t("Quotes")}</legend>
              {rfqOffers.list.map((offer, index) => (
                <label key={offer.maker.name}>
                  <input
                    type="radio"
                    name="private-quote"
                    checked={rfqOffers.picked === offer.maker.name}
                    onChange={() =>
                      setOffers({ ...rfqOffers, picked: offer.maker.name })
                    }
                    disabled={disabled}
                  />
                  <span>
                    <strong>
                      {say(offer.maker.name)}
                      {index === 0 ? ` · ${t("Best")}` : ""}
                    </strong>
                    <small>
                      {formatSwapAmount(
                        offer.assetsOut,
                        destinationDecimals,
                        destination,
                        "nearest",
                      )}{" "}
                      {destination} ·{" "}
                      {t("{bps}% over the market swap", {
                        bps: (offer.maker.improvementBps / 100).toFixed(2),
                      })}
                    </small>
                  </span>
                </label>
              ))}
            </fieldset>
          ) : null}
          <button
            type="button"
            className="button secondary full-width"
            disabled={disabled || !valid || asking}
            onClick={() => void askMakers()}
          >
            {asking
              ? t("Asking makers…")
              : rfqOffers
                ? t("Ask again")
                : t("Get best quote")}
          </button>
          <p className="fine-print">{say(privateQuotes!.note)}</p>
        </div>
      ) : (
        <div className="swap-ticket-rate" aria-live="polite">
          <span>
            {exchangeRate
              ? `1 ${destination} = ${exchangeRate.toLocaleString("en-US", { maximumFractionDigits: source === "WBTC" ? 8 : 6 })} ${source}`
              : config.walletDeployment
                ? t("Set your minimum receive before review")
                : t("Enter an amount to get a quote")}
          </span>
          <button
            type="button"
            className="text-button"
            onClick={() => setSettings(true)}
          >
            {t("{slippage}% slippage", { slippage })}
          </button>
        </div>
      )}
      {quoteError && (
        <p className="form-error" role="status">
          {say(quoteError)}
        </p>
      )}
      <button
        className="button primary swap-page-review"
        disabled={
          disabled ||
          !valid ||
          (!limitMode && !rfqMode && !marketAvailable) ||
          (limitMode && (!limitAvailable || !limitValid)) ||
          (rfqMode && !pickedOffer)
        }
        onClick={() =>
          open({
            kind,
            minimum: limitMode ? minimum : undefined,
            expiryMinutes: limitMode ? String(expiryMinutes) : undefined,
            source,
            destination,
            // Sold from plain funds first; received earning unless turned off.
            destinationEarning: earnYield && canEarn(destination),
            amount,
            slippage,
            ...(rfqMode && pickedOffer ? { maker: pickedOffer.maker } : {}),
            estimate:
              quote?.assetsOut && quote.at
                ? { assetsOut: quote.assetsOut, at: quote.at }
                : undefined,
          })
        }
      >
        {limitMode
          ? t("Review limit order")
          : rfqMode
            ? t("Review quote")
            : t("Review swap")}
      </button>
      <SwapPrivacyNote />
    </SwapTicket>
  );
}
