import { popupType } from "../../../shared/apple-webkit";
import {
  useEffect,
  useRef,
  useState,
  useImperativeHandle,
  type Ref,
  type ReactNode,
} from "react";
import { SlidersHorizontal } from "lucide-react";
import type { Config, TokenSymbol } from "../types";
import { tradeValue } from "./TradeUsd";
import { units, normalizeAmountInput, parseAmount } from "../math";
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
import { formatSwapAmount } from "../swap-amount";
import { decimalUnits } from "../number-format";
import { demoAmount, demoSwapInput } from "../preview/demo";
import { demoSwapPair } from "../preview/markets";
import { PrivateQuotesTab, SwapTicket, TradeVisibility } from "./SwapTicket";
import { canEarn } from "../swap-asset";
import { useEarnOnSwap } from "../use-earn-preference";
import { LimitPricePanel } from "./trade/LimitPricePanel";
import { ExpiryChips } from "./trade/ExpiryChips";
import { inputNumber, type Book } from "./trade/order-book";
import "./trade/trade.css";
import {
  DemoQuotePicker,
  type DemoQuotes,
  type PrivateQuoteMaker,
} from "./rfq/DemoQuotePicker";
import {
  SWAP_QUOTE_DEBOUNCE_MS,
  defaultSlippage,
  parseSlippageBps,
} from "../slippage";
import { en, say, t } from "../../../shared/i18n/core";

export interface SwapDraft {
  kind?: "market" | "limit" | "rfq";
  /** The private quote chosen on the Private quotes tab. */
  maker?: PrivateQuoteMaker;
  minimum?: string;
  /** An in-progress limit price may be set before an amount has been entered. */
  limitPrice?: string;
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
  balances: available,
  marketAvailable = true,
  initialDraft,
  draft,
  book,
  orders,
  ordersCount = 0,
  privateQuotes,
}: {
  /** The Private quotes tab, where makers quote the ticket's amount; absent, no tab. */
  privateQuotes?: readonly PrivateQuoteMaker[];
  config: Config;
  open: (draft: SwapDraft) => void;
  disabled: boolean;
  marketAvailable?: boolean;
  balances?: Record<TokenSymbol, bigint>;
  /** The order under review, when returning to the page while it waits. */
  initialDraft?: SwapDraft;
  draft?: Ref<SwapDraft>;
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
  const [{ source, destination }, setPair] = useState(
    () => initialDraft ?? demoSwapPair(tokens, available),
  );
  // The ticket opens on Swap; Limit is one click away. Where Swap can't be used, on Limit.
  const [kind, setKind] = useState<"market" | "limit" | "rfq">(
    initialDraft?.kind === "rfq" && !privateQuotes
      ? "market"
      : (initialDraft?.kind ?? (marketAvailable ? "market" : "limit")),
  );
  const limitMode = kind === "limit";
  const rfqMode = kind === "rfq";
  /** The makers' answers to "Get best quote", for the fields they were asked about. */
  const [offers, setOffers] = useState<DemoQuotes & { fields: string }>();
  const [asking, setAsking] = useState(false);
  const sourceDecimals = config.tokens.find(
    (t) => t.symbol === source,
  )!.decimals;
  const destinationDecimals = config.tokens.find(
    (t) => t.symbol === destination,
  )!.decimals;
  const [minimum, setMinimum] = useState(initialDraft?.minimum ?? "");
  const [limitPrice, setLimitPrice] = useState(() => {
    if (initialDraft?.limitPrice !== undefined) return initialDraft.limitPrice;
    const rate = Number(initialDraft?.minimum) / Number(initialDraft?.amount);
    return rate > 0 && Number.isFinite(rate) ? inputNumber(rate, 12) : "";
  });
  const [priceEdited, setPriceEdited] = useState(
    Boolean(initialDraft?.minimum || initialDraft?.limitPrice),
  );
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
  // Preserve the user's inputs when visiting Shield, without carrying a quote back.
  useImperativeHandle(
    draft,
    () => ({
      kind,
      source,
      destination,
      amount,
      slippage: ownSlippage,
      minimum: limitMode && priceEdited ? minimum : undefined,
      limitPrice: limitMode && priceEdited ? limitPrice : undefined,
      expiryMinutes:
        limitMode && expiryMinutes ? String(expiryMinutes) : undefined,
    }),
    [
      kind,
      source,
      destination,
      amount,
      ownSlippage,
      limitMode,
      priceEdited,
      minimum,
      limitPrice,
      expiryMinutes,
    ],
  );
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
  const balances =
    available &&
    Object.fromEntries(
      config.tokens.map(({ symbol, decimals }) => [
        symbol,
        decimalUnits(available[symbol], decimals),
      ]),
    );
  const {
    amount: sellUnits,
    error: amountError,
    maximum,
  } = demoSwapInput(
    amount,
    source,
    destination,
    available?.[source] ?? 0n,
    config,
  );
  const [estimate, setEstimate] = useState<{
    fields: string;
    output?: string;
    outputValue?: number;
    simulated?: boolean;
    assetsOut?: string;
    at?: number;
    error?: string;
  }>();
  const fields = `${kind}:${source}:${destination}:${amount}:${slippage}`;
  const quotable =
    source !== destination &&
    sellUnits !== undefined &&
    (limitMode || parseSlippageBps(slippage) !== undefined);
  const valid = quotable && !amountError;
  const marketQuoteEnabled =
    !limitMode &&
    !rfqMode &&
    quotable &&
    !disabled &&
    marketAvailable &&
    !config.walletDeployment;
  /** Asks every maker for the ticket's amount: each quotes over the market swap. */
  async function askMakers() {
    if (!privateQuotes || sellUnits === undefined || !valid || disabled) return;
    pending.current?.abort();
    const controller = new AbortController();
    pending.current = controller;
    setAsking(true);
    try {
      const market = await readSwapEstimate(
        config,
        source,
        destination,
        sellUnits,
        controller.signal,
        parseSlippageBps(slippage),
      );
      if (controller.signal.aborted) return;
      const list = privateQuotes
        .map((maker) => ({
          maker,
          assetsOut:
            (market.assetsOut * BigInt(10_000 + maker.improvementBps)) /
            10_000n,
        }))
        .sort((a, b) => (b.assetsOut > a.assetsOut ? 1 : -1));
      setOffers({ fields, list, picked: list[0]?.maker.name ?? "" });
    } catch (error) {
      if (controller.signal.aborted) return;
      setOffers(undefined);
      setEstimate({
        fields,
        error:
          error instanceof Error
            ? error.message
            : en("Makers could not quote. Try again."),
      });
    } finally {
      if (!controller.signal.aborted) setAsking(false);
    }
  }
  useEffect(() => {
    setAsking(false);
    setOffers(undefined);
    setEstimate(undefined);
    setQuoting(marketQuoteEnabled);
    const timer = marketQuoteEnabled
      ? setTimeout(() => void getQuote(), SWAP_QUOTE_DEBOUNCE_MS)
      : undefined;
    return () => {
      clearTimeout(timer);
      pending.current?.abort();
    };
  }, [fields, config, marketQuoteEnabled, valid, disabled]);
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
        config.preview
          ? demoAmount(minimum, destination)
          : parseAmount(minimum, destinationDecimals),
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
  const currentEstimate =
    (marketQuoteEnabled || valid) && estimate?.fields === fields
      ? estimate
      : undefined;
  const rfqOffers =
    valid && rfqMode && offers?.fields === fields ? offers : undefined;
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
    : currentEstimate;
  const quoteError = currentEstimate?.error;
  const refreshIn = useSwapRefresh(
    marketQuoteEnabled && Boolean(quote),
    quoting,
    () => void getQuote(),
  );
  const inputValue = Number(amount);
  const outputValue = quote?.outputValue ?? NaN;
  const exchangeRate =
    inputValue > 0 && outputValue > 0 ? inputValue / outputValue : undefined;
  return (
    <SwapTicket
      orders={orders}
      ordersCount={ordersCount}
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
            <PrivateQuotesTab
              active={kind === "rfq"}
              disabled={disabled}
              onClick={() => {
                setSettings(false);
                setKind("rfq");
              }}
            />
          )}
        </div>
      }
      market={
        limitMode && book
          ? {
              base: source,
              quote: destination,
              price: marketPrice,
              readBook: () => book(source, destination, marketPrice),
              onPrice: disabled
                ? undefined
                : (price) => changePrice(inputNumber(price, 12)),
            }
          : undefined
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
        visibility={<TradeVisibility kind={kind} />}
        network={networkName(config)}
        source={source}
        destination={destination}
        sources={tokens}
        destinations={tokens.filter((t) => t !== source)}
        amount={amount}
        onAmount={(value) => {
          const next = normalizeAmountInput(value);
          setAmount(next);
          if (limitMode && limitPrice) applyLimit(next, limitPrice);
        }}
        onSource={(value) => {
          setPair({
            source: value,
            destination: value === destination ? source : destination,
          });
          resetPair();
        }}
        onDestination={(value) => {
          setPair({ source, destination: value });
          resetPair();
        }}
        onReverse={() => {
          setPair({ source: destination, destination: source });
          resetPair();
        }}
        balance={balances?.[source]}
        onMax={
          maximum === 0n
            ? undefined
            : () => {
                const max = decimalUnits(maximum, sourceDecimals);
                setAmount(max);
                if (limitMode && limitPrice) applyLimit(max, limitPrice);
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
        outputLoading={quotable && (quoting || asking) && !quote?.output}
        inputUsd={quotable ? tradeValue(prices, source, inputValue) : undefined}
        amountError={amountError}
        outputUsd={tradeValue(
          prices,
          destination,
          limitMode ? minimumValue : outputValue,
        )}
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
          {!limitAvailable && (
            <p className="fine-print">
              {t("Limit order placement is unavailable on this deployment.")}
            </p>
          )}
        </div>
      ) : rfqMode ? (
        rfqOffers &&
        pickedOffer && (
          <div className="private-quotes" aria-live="polite">
            <DemoQuotePicker
              offers={rfqOffers}
              pick={(picked) => setOffers({ ...rfqOffers, picked })}
              destination={destination}
              destinationDecimals={destinationDecimals}
              disabled={disabled || asking}
            />
            <button
              type="button"
              className="button secondary full-width"
              disabled={disabled || !valid || asking}
              onClick={() => void askMakers()}
            >
              {asking ? t("Asking makers…") : t("Ask again")}
            </button>
          </div>
        )
      ) : (
        <div className="swap-ticket-rate" aria-live="polite">
          <span>
            {exchangeRate
              ? `1 ${destination} = ${exchangeRate.toLocaleString("en-US", { maximumFractionDigits: source === "WBTC" ? 8 : 6 })} ${source}`
              : amountError
                ? null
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
      {rfqMode && !pickedOffer ? (
        <button
          type="button"
          className="button primary swap-page-review"
          disabled={disabled || !valid || asking}
          onClick={() => void askMakers()}
        >
          {asking ? t("Asking makers…") : t("Get best quote")}
        </button>
      ) : (
        <button
          className="button primary swap-page-review"
          disabled={
            disabled ||
            !valid ||
            (!limitMode && !rfqMode && !marketAvailable) ||
            (limitMode && (!limitAvailable || !limitValid)) ||
            (rfqMode && asking)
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
      )}
      <SwapPrivacyNote />
    </SwapTicket>
  );
}
