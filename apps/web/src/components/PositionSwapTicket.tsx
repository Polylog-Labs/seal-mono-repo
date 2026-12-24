import { popupType } from "../../../shared/apple-webkit";
import { stableCentsAmount } from "../assets";
import type { MarketSwap } from "../market-swap";
import {
  formatSwapAmount,
  MAX_PROTOCOL_FEE_BPS,
  plainSwapAmount,
} from "../swap-amount";
import { useIntentFeeBps } from "../fee-policy";
import { marketReceive, quoteNet } from "../trade-receive";
import { feeTerms, reviewAmount } from "../order-terms";
import { SwapDetail } from "./SwapDetail";
import { PrivateQuotesTab, SwapTicket, TradeVisibility } from "./SwapTicket";
import {
  useEffect,
  useLayoutEffect,
  useImperativeHandle,
  type Ref,
  useMemo,
  useRef,
  useState,
  type ReactNode,
} from "react";
import { useEarnOnSwap } from "../use-earn-preference";
import { defaultSwapPair } from "../swap-asset";
import { formatUnits, parseUnits } from "ethers";
import type { PoolPosition } from "../types";
import type { Config, TokenSymbol } from "../types";
import { accountRpc } from "../rpc";
import {
  marketAuctionStart,
  belowMarketPercent,
  belowMarketText,
  minimumOrderText,
  minimumOrderUsd,
  orderUsd,
  solverGasInBuyToken,
  swapQuoter,
} from "../position-swap-quote";
import { quoteIntent } from "../ethereum-intent-routing";
import { networkName } from "../network";
import { money, normalizeAmountInput } from "../math";
import { useUsdPrices } from "../prices";
import {
  defaultSlippage,
  parseSlippageBps,
  SWAP_QUOTE_DEBOUNCE_MS,
} from "../slippage";
import { LoaderCircle, SlidersHorizontal } from "lucide-react";
import { InfoTooltip } from "./InfoTooltip";
import { TWO_PROOFS_TIP } from "../order-preparation";
import { SwapSettingsPopover } from "./SwapSettingsPopover";
import { DarkPoolQuotes, darkPoolCheck, type DarkPoolView } from "./RfqRoute";
import {
  ASK_AGAIN,
  RFQ_RENEWALS,
  offerLive,
  rfqSizeBucket,
} from "../rfq-route";
import { SwapAmountCards, SwapPrivacyNote, SwapQuoteRefresh } from "./SwapForm";
import { LimitPricePanel } from "./trade/LimitPricePanel";
import { ExpiryChips } from "./trade/ExpiryChips";
import { inputNumber, type Book } from "./trade/order-book";
import "./trade/trade.css";
import { useSwapRefresh } from "../use-swap-refresh";
import { expiryInMinutes, type OrderExpiry } from "./OrderExpiryField";
import {
  NOTHING_IN_FLIGHT,
  fundsName,
  fundsShortfall,
  shortfallCopy,
  spendFrom,
  type FundsRemedy,
  type HoldingOrder,
  type InFlightHold,
  type PositionFunds,
} from "../position-funds";
import { FundsFrom, FundsShortfallNote } from "./FundsFrom";
import { en, say, t } from "../../../shared/i18n/core";
import { Rich } from "../../../shared/i18n/Rich";

export type TicketMode = "market" | "limit" | "rfq";

/**
 * What the relayer takes for a swap, in the sold token's units, paid on top of the sale: a
 * split's fee when the note is split first. 0 when it takes nothing.
 */
export interface SwapRelayFee {
  amount: bigint;
}

/** Editable values only. A return from Shield must request fresh quotes. */
export interface SwapInputs {
  picked?: string;
  limit: string;
  limitPrice: string;
  priceEdited: boolean;
  ownSlippage?: string;
}

interface Props {
  draft?: Ref<SwapInputs>;
  initialInputs?: SwapInputs;
  config: Config;
  sell: PoolPosition;
  buy: PoolPosition;
  /** Start an untouched ticket on the account's largest spendable asset. */
  defaultToBalances?: boolean;
  select: (
    sell: PoolPosition,
    buy: PoolPosition,
    reason: "choose" | "sync",
  ) => void;
  amount: string;
  setAmount: (amount: string) => void;
  /** Swap is a market order, Limit an order at your price, Private quotes a maker's quote. */
  mode: TicketMode;
  setMode: (mode: TicketMode) => void;
  balance?: bigint;
  /** Spendable assets of every position, by position id. Unset until they are known. */
  balances?: Record<string, bigint>;
  busy: boolean;
  /** The published swap shown in place of the ticket, until its panel closes. */
  followedSwap?: MarketSwap;
  opened: boolean;
  open: () => void;
  /** While `busy`: what the account is busy with, so a locked form says why. */
  waiting?: string;
  marketAvailable: boolean;
  relayAvailable: boolean;
  /**
   * `estimate` is the quoted output of a market order, in the buy token, and `solverGas` what
   * a solver's fill of it costs in gas, in the buy token too. Both are decimal amounts.
   */
  /** `belowMarket`: how far below the reference prices a market quote is, as the ticket warns. */
  review: (
    minimum: string,
    estimate?: string,
    solverGas?: string,
    belowMarket?: number,
  ) => void;
  /** Assets of each position held by open orders (they back those orders until they close). */
  heldByOrders?: Record<string, bigint>;
  /** The open orders holding each position's notes, to say which and offer their cancellation. */
  holdingOrders?: Record<string, readonly HoldingOrder[]>;
  /** Opens an open order's cancellation. */
  cancelOrder?: (id: string) => void;
  /** What each position's actions in flight spend (none of it in `balances`), by position id. */
  inFlight?: Record<string, InFlightHold>;
  /** Opens Activity, where a payment waiting for its batch can be sent now. */
  openActivity?: () => void;
  /** Sends a payment waiting for its batch now (its in-flight record's id), from its review. */
  sendNow?: (id: string) => void;
  /** Keep quote renewal and stale-term checks running while the review replaces the ticket. */
  reviewing?: boolean;
  /** Called when the ticket changes while a review is open: the review's terms are stale. */
  onEdit?: () => void;
  /** The Private quotes tab, when the deployment has an RFQ adapter. */
  darkPool?: DarkPoolView;
  expiry: OrderExpiry;
  setExpiry: (value: OrderExpiry) => void;
  /** Open orders for the selected pair, priced in the buy asset per sell asset. */
  book?: (
    base: TokenSymbol,
    quote: TokenSymbol,
  ) => { book: Book; note?: string };
  /** The account's orders, shown under the book when the market panel is open. */
  orders?: ReactNode;
  ordersCount?: number;
  /**
   * Whether an order of `amount` (token units) of `position` splits its note first, so runs two
   * private proofs; with `use`, the nearest amount that runs one, at least `minimum`.
   */
  proofAdvice?: (
    position: string,
    amount: bigint,
    market: boolean,
    minimum: bigint,
  ) => { use?: bigint } | undefined;
  /** What the relayer takes for a swap of `amount` (token units) of `position`; unknown: none. */
  relayFee?: (
    position: string,
    amount: bigint,
  ) => Promise<SwapRelayFee | undefined>;
}

export function PositionSwapTicket({
  draft,
  initialInputs,
  config,
  sell,
  buy,
  defaultToBalances,
  select,
  amount,
  setAmount,
  mode,
  setMode,
  balance,
  balances,
  busy,
  followedSwap,
  reviewing,
  onEdit,
  darkPool,
  heldByOrders,
  holdingOrders,
  cancelOrder,
  inFlight,
  openActivity,
  sendNow,
  opened,
  open,
  waiting,
  marketAvailable,
  relayAvailable,
  review,
  expiry,
  setExpiry,
  book,
  orders,
  ordersCount = 0,
  proofAdvice,
  relayFee,
}: Props) {
  const positions = config.walletDeployment!.positions;
  // Each token has a plain (idle) and a yield-bearing (Aave) position, and an
  // order sells from one: notes of two never go into one order. The ticket
  // names the one it sells from, starts from the one with the most free and
  // keeps one picked by hand. It receives the Aave one unless earning is off.
  const symbols = [...new Set(positions.map((p) => p.symbol as TokenSymbol))];
  const [earnYield, setEarnYield] = useEarnOnSwap();
  const versionsOf = (symbol: string) =>
    [
      positions.find((p) => p.symbol === symbol && p.mode === "idle"),
      positions.find((p) => p.symbol === symbol && p.mode === "aave"),
    ].filter((p): p is PoolPosition => Boolean(p));
  /** What a position can sell now: `balances` already leaves out what open orders hold. */
  const free = (p: PoolPosition) => balances?.[p.id] ?? 0n;
  const fundsOf = (p: PoolPosition): PositionFunds => {
    const held = heldByOrders?.[p.id] ?? 0n;
    return {
      id: p.id,
      mode: p.mode === "idle" ? "idle" : "aave",
      total: free(p) + held,
      held,
      orders: holdingOrders?.[p.id] ?? [],
      inFlight: inFlight?.[p.id] ?? NOTHING_IN_FLIGHT,
    };
  };
  /** The position picked by hand, kept until the token changes. */
  const [picked, setPicked] = useState(initialInputs?.picked);
  /** The position chosen for a token once its balances were known: it stays after. */
  const started = useRef<{ symbol: string; id: string }>(undefined);
  /** `preferred` while it holds anything, else the position with the most free. */
  const sellFor = (symbol: string, preferred?: string) => {
    const versions = versionsOf(symbol);
    const chosen = spendFrom(versions.map(fundsOf), preferred);
    return versions.find((p) => p.id === chosen?.id) ?? versions[0];
  };
  const defaultFor = (symbol: string) => sellFor(symbol);
  const buyFor = (symbol: string) => {
    const [idle, aave] = [
      positions.find((p) => p.symbol === symbol && p.mode === "idle"),
      positions.find((p) => p.symbol === symbol && p.mode === "aave"),
    ];
    return (earnYield ? (aave ?? idle) : (idle ?? aave))!;
  };
  /** The same spendable total across positions drives the picker and the initial pair. */
  const tokenBalances =
    balances &&
    Object.fromEntries(
      symbols.map((symbol) => {
        const versions = versionsOf(symbol);
        const available = versions.reduce((sum, p) => sum + free(p), 0n);
        return [symbol, formatUnits(available, versions[0].decimals)];
      }),
    );
  // One settings popover in the ticket's header, for every order type: slippage where a quote
  // sets the price, and whether received assets earn yield.
  const settingsTrigger = useRef<HTMLButtonElement>(null);
  const [settings, setSettings] = useState(false);
  // The pair's default until the person sets their own, which then holds for every pair.
  const [ownSlippage, setSlippage] = useState(initialInputs?.ownSlippage);
  const slippage =
    ownSlippage ??
    defaultSlippage(sell.symbol, buy.symbol, mode === "rfq" ? "rfq" : "market");
  const slippageBps = parseSlippageBps(slippage);
  const [limit, setLimit] = useState(initialInputs?.limit ?? "");
  const [limitPrice, setLimitPrice] = useState(initialInputs?.limitPrice ?? "");
  const rfq = mode === "rfq" && darkPool ? darkPool : undefined;
  // A maker's quote is exact: the buy field shows it, with no slippage minimum.
  const offer = rfq?.selected;
  const liveOffer = Boolean(offer && offerLive(offer));
  // Editing the ticket after a review closes that review: confirming must never execute old terms.
  // A renewed quote is new terms too, even from the same maker.
  const edited = `${mode}|${sell.id}|${buy.id}|${amount}|${limit}|${limitPrice}|${slippage}|${offer ? `${offer.maker}:${offer.validUntil}:${offer.buyAssets}` : ""}`;
  const reviewedTerms = useRef(edited);
  useEffect(() => {
    if (!reviewing) {
      reviewedTerms.current = edited;
      return;
    }
    if (reviewedTerms.current !== edited) onEdit?.();
  }, [edited, reviewing, onEdit]);
  const [priceEdited, setPriceEdited] = useState(
    initialInputs?.priceEdited ?? false,
  );
  useImperativeHandle(
    draft,
    () => ({ picked, limit, limitPrice, priceEdited, ownSlippage }),
    [picked, limit, limitPrice, priceEdited, ownSlippage],
  );
  const [revision, setRevision] = useState(0);
  const [quote, setQuote] = useState<{
    key: string;
    amount?: bigint;
    /** The gas price read with the quote, for the solver's gas. */
    gasPriceWei?: bigint;
    fillGas?: bigint;
    /** The quoter answered and no route, direct or through WETH or USDC, quotes the pair. */
    noRoute?: boolean;
  }>();
  const quoter = useMemo(
    () => swapQuoter(config, sell.underlying, buy.underlying),
    [config, sell.underlying, buy.underlying],
  );
  const manual = mode === "limit" || (mode === "market" && !quoter);
  const quoting = mode === "market" && Boolean(quoter);
  const { prices } = useUsdPrices(true, config);
  // The intent adapter's fee, for a swap's expected amount after fees.
  const feeBps = useIntentFeeBps(config);
  const usd = (symbol: string, text: string) => {
    const price = prices[symbol as TokenSymbol]?.usd;
    return price && Number(text) > 0 ? money(price * Number(text)) : undefined;
  };
  const sellUsd = prices[sell.symbol as TokenSymbol]?.usd,
    buyUsd = prices[buy.symbol as TokenSymbol]?.usd;
  const ethUsd = prices.ETH?.usd ?? prices.WETH?.usd;
  const marketPrice = sellUsd && buyUsd ? sellUsd / buyUsd : undefined;
  const applyLimit = (nextAmount: string, nextPrice: string) => {
    const product = Number(nextAmount) * Number(nextPrice);
    setLimit(product > 0 ? inputNumber(product, buy.decimals) : "");
  };
  // Follow the market until the price is edited, as a limit ticket should.
  useEffect(() => {
    if (mode !== "limit" || priceEdited || !marketPrice) return;
    const next = inputNumber(marketPrice, 12);
    setLimitPrice(next);
    applyLimit(amount, next);
  }, [mode, priceEdited, marketPrice, sell.symbol, buy.symbol]);
  const changePrice = (next: string) => {
    setPriceEdited(true);
    setLimitPrice(next);
    applyLimit(amount, next);
  };
  const changeAmount = (next: string) => {
    setAmount(next);
    if (mode === "limit" && limitPrice) applyLimit(next, limitPrice);
  };
  const key = [
    quoter?.address,
    config.chainId,
    sell.id,
    buy.id,
    amount,
    mode,
    revision,
  ].join(":");
  let sellAmount = 0n;
  try {
    sellAmount = parseUnits(amount, sell.decimals);
  } catch {
    /* Incomplete amount */
  }
  const sellFunds = versionsOf(sell.symbol).map(fundsOf);
  const shortfall =
    opened && balances !== undefined
      ? fundsShortfall(sellFunds, sell.id, sellAmount)
      : undefined;
  const insufficient = Boolean(shortfall);
  // Keep public estimates available before opening an account. Once funds are
  // known, a quote must fit the selected position, excluding any holds.
  const canQuote = quoting && sellAmount > 0n && !insufficient;
  useEffect(() => {
    if (!canQuote || !quoter) return;
    let active = true;
    const timer = setTimeout(async () => {
      try {
        const rpc = accountRpc(config);
        const gasPrice = await rpc
          .send("eth_gasPrice", [])
          .then((price: string) => BigInt(price))
          .catch(() => undefined);
        const best = await quoteIntent(
          rpc,
          quoter,
          sell.underlying,
          buy.underlying,
          sellAmount,
          (gas) =>
            solverGasInBuyToken({
              gas,
              gasPriceWei: gasPrice,
              buyDecimals: buy.decimals,
              buyIsEth: buy.symbol === "WETH" || buy.symbol === "ETH",
              ethUsd,
              buyUsd,
            }),
        );
        if (active)
          setQuote({
            key,
            amount: best?.amountOut,
            gasPriceWei: gasPrice,
            fillGas: best?.gas,
            noRoute: !best,
          });
      } catch {
        if (active) setQuote({ key });
      }
    }, SWAP_QUOTE_DEBOUNCE_MS);
    return () => {
      active = false;
      clearTimeout(timer);
    };
  }, [
    key,
    canQuote,
    quoter,
    sellAmount,
    config,
    sell.underlying,
    buy.underlying,
    buy.symbol,
    buy.decimals,
    buyUsd,
    ethUsd,
  ]);
  const current = canQuote && quote?.key === key ? quote : undefined;
  const loading = canQuote && !current;
  const refresh = () => setRevision((n) => n + 1);
  const seconds = useSwapRefresh(canQuote && !busy, loading, refresh);
  // Makers are asked only on "Get best quote", for the amount rounded down into its size bucket.
  // The amount on the ticket becomes that size as the request goes out, so the request, the
  // quotes and the review all show the same amount.
  const bucket = rfqSizeBucket(sellAmount);
  const bucketText = formatUnits(bucket, sell.decimals).replace(/\.0$/, "");
  /** Automatic re-asks since the last press: a quote that runs out under review is renewed. */
  const [renewals, setRenewals] = useState(0);
  const askMakers =
    rfq?.askAgain &&
    (() => {
      if (bucket !== sellAmount) changeAmount(bucketText);
      setRenewals(0);
      rfq.askAgain!();
    });
  // Max slippage holds each quote to the round's reference: the market quote on Swap for the
  // asked size, or the best maker quote when the market has none. Only a quote within it is taken.
  const check = rfq
    ? darkPoolCheck(rfq.result, { bps: slippageBps })
    : undefined;
  const takeable = Boolean(
    offer && liveOffer && check && offer.buyAssets >= check.floor,
  );
  /** The quote under review ran out before it was confirmed. */
  const expiredInReview = Boolean(rfq && reviewing && offer && !liveOffer);
  // The unchanged ticket mirrors the order being watched. Its own hold is
  // expected. Keep it out of spendable funds even while hiding the warning.
  const watchingOwnHold =
    mode === "market" &&
    followedSwap?.sell.position === sell.id &&
    followedSwap.buy.position === buy.id &&
    followedSwap.sell.amount === amount &&
    holdingOrders?.[sell.id]?.some(
      (order) => order.id.toLowerCase() === followedSwap.id.toLowerCase(),
    );
  const shortfallNote =
    shortfall && !watchingOwnHold
      ? shortfallCopy(shortfall, {
          symbol: sell.symbol,
          verb: "Sell",
          // A stablecoin as money, to the cent; the balance line and the field keep every decimal.
          amount: (units) =>
            stableCentsAmount(units, sell.decimals, sell.symbol),
          now: Date.now(),
          cancel: Boolean(cancelOrder),
          sendNow: Boolean(sendNow),
          activity: Boolean(openActivity),
        })
      : undefined;
  /** Both positions hold some of the token: the ticket offers the other. */
  const splitFunds =
    opened &&
    balances !== undefined &&
    sellFunds.length > 1 &&
    sellFunds.some((f) => f.id !== sell.id && f.total > 0n);
  const choosePosition = (position: string, units?: bigint) => {
    const next = versionsOf(sell.symbol).find((p) => p.id === position);
    if (!next) return;
    setPicked(next.id);
    if (next.id !== sell.id) select(next, buy, "choose");
    if (units !== undefined)
      changeAmount(formatUnits(units, sell.decimals).replace(/\.0$/, ""));
  };
  const remedy = (way: FundsRemedy) =>
    way.kind === "cancel"
      ? cancelOrder?.(way.order)
      : way.kind === "activity"
        ? openActivity?.()
        : way.kind === "sendNow"
          ? sendNow?.(way.id)
          : choosePosition(way.position, way.amount);
  // An order that splits its note first runs two private proofs: said quietly, with the nearest
  // amount that runs one, never under the pair's smallest order. A maker's trade isn't split.
  const smallestOrder =
    sellUsd && sellUsd > 0
      ? parseUnits(
          (minimumOrderUsd(config) / sellUsd).toFixed(
            Math.min(sell.decimals, 18),
          ),
          sell.decimals,
        )
      : 0n;
  const proofs =
    opened && !rfq && !insufficient && sellAmount > 0n && proofAdvice
      ? proofAdvice(sell.id, sellAmount, mode === "market", smallestOrder)
      : undefined;
  const canAsk =
    !insufficient &&
    Boolean(askMakers) &&
    Boolean(rfq?.account && rfq.loaded && rfq.makers.length) &&
    !rfq?.asking &&
    bucket > 0n &&
    slippageBps !== undefined &&
    !(rfq?.result?.phase === "none" && !ASK_AGAIN.has(rfq.result.why));
  // The quote under review ran out: ask the same makers again, at most `RFQ_RENEWALS` times, and
  // the new best quote within the same slippage opens for review by itself.
  useEffect(() => {
    if (!expiredInReview || !rfq?.askAgain || rfq.asking) return;
    // After the last renewal, return to the ticket for a fresh request.
    if (renewals >= RFQ_RENEWALS) {
      onEdit?.();
      return;
    }
    setRenewals((n) => n + 1);
    rfq.askAgain(true);
  }, [expiredInReview]);
  // New quotes, asked by a press or a renewal: the best within max slippage is reviewed at once,
  // so nobody has to pick and click before it runs out. Quotes already shown when the ticket
  // opened are not.
  // Remember results even on the other tabs so changing tabs never accepts
  // a previous response as a new request.
  const result = darkPool?.result;
  const seenResult = useRef(result);
  useEffect(() => {
    if (!result || result === seenResult.current) return;
    seenResult.current = result;
    if (!rfq || !opened || busy || reviewing || !check?.offer) return;
    rfq.pick(check.offer.maker);
    review("");
  }, [result]);
  /** Review the selected quote; the review keeps it even if a better one turns up. */
  const reviewQuote = () => {
    if (offer) rfq?.pick(offer.maker);
    review("");
  };
  const offerInto = offer
    ? positions.find(
        (p) => p.id.toLowerCase() === offer.buyPosition.toLowerCase(),
      )
    : undefined;
  const protocolFee = feeBps ?? MAX_PROTOCOL_FEE_BPS;
  // The hash-based solver verifies a STARK proof. Budget its gas before applying the floor.
  const solverGas = quoting
    ? solverGasInBuyToken({
        gasPriceWei: current?.gasPriceWei,
        gas: current?.fillGas,
        buyDecimals: buy.decimals,
        buyIsEth: buy.symbol === "WETH" || buy.symbol === "ETH",
        ethUsd: prices.ETH?.usd ?? prices.WETH?.usd,
        buyUsd,
      })
    : undefined;
  const minimum = manual
    ? limit
    : rfq || !current?.amount || slippageBps === undefined
      ? ""
      : formatUnits(
          config.sealPool
            ? marketAuctionStart(
                (current.amount * BigInt(10_000 - slippageBps)) / 10_000n,
                protocolFee,
                solverGas,
              )
            : (current.amount * BigInt(10_000 - slippageBps)) / 10_000n,
          buy.decimals,
        );
  let minimumUnits = 0n;
  try {
    minimumUnits = parseUnits(minimum, buy.decimals);
  } catch {
    /* Incomplete amount */
  }
  // What the relayer takes for this swap, asked again with each quote: a split's fee when the
  // note is split first. Until it is known (or without an account) the ticket shows no such row.
  const [swapFee, setSwapFee] = useState<{ key: string; fee?: SwapRelayFee }>();
  useEffect(() => {
    if (
      !relayFee ||
      !opened ||
      rfq ||
      insufficient ||
      sellAmount <= 0n ||
      (quoting && !current?.amount)
    )
      return;
    let live = true;
    relayFee(sell.id, sellAmount).then(
      (fee) => live && setSwapFee({ key, fee }),
      () => live && setSwapFee({ key }),
    );
    return () => {
      live = false;
    };
  }, [key, current, opened, quoting, insufficient, mode]);
  const shownFee = swapFee?.key === key ? swapFee.fee : undefined;
  const unitsText = (units: bigint) =>
    formatUnits(units, sell.decimals).replace(/\.0$/, "");
  /** MAX: the free balance. */
  const sellMax = (units: bigint) => changeAmount(unitsText(units));
  // A market swap after every fee, as its review computes it: expected where its auction opens
  // (the quote less the solver's gas and the protocol fee, at the most the fee can be until it
  // is read), at least its minimum, and the relayer's fee on top of the sale.
  const market =
    quoting && current?.amount
      ? marketReceive({
          quote: current.amount,
          minimum: minimumUnits,
          feeBps: protocolFee,
          solverGas,
          buy,
          relayFee: shownFee && {
            symbol: sell.symbol,
            decimals: sell.decimals,
            amount: shownFee.amount,
          },
        })
      : undefined;
  // The Buy amount is what lands after every fee: a limit order's exactly, a maker's quote
  // exactly, a swap's expected amount.
  const quoted = manual
    ? undefined
    : rfq
      ? offer && {
          units: quoteNet(offer),
          decimals: offerInto?.decimals ?? buy.decimals,
        }
      : market && { units: market.start, decimals: buy.decimals };
  // Exact, for the checks and its USD value; the field shows it rounded to the nearest.
  const output = manual
    ? limit
    : quoted && formatUnits(quoted.units, quoted.decimals);
  const shownOutput = manual
    ? limit
    : quoted &&
      plainSwapAmount(quoted.units, quoted.decimals, buy.symbol, "nearest");
  // The token's positions that may receive a maker's payment, the ticket's first.
  const buyPositions = [
    buy.id,
    ...versionsOf(buy.symbol)
      .filter((p) => p.id !== buy.id)
      .map((p) => p.id),
  ];
  const expirySeconds = expiryInMinutes(expiry) * 60;
  const expiryValid = Number.isSafeInteger(expirySeconds) && expirySeconds > 0;
  // A slippage tighter than the solver's gas leaves it nothing to fill with.
  const tightSlippage =
    !config.sealPool &&
    quoting &&
    solverGas !== undefined &&
    current?.amount !== undefined &&
    minimumUnits > 0n &&
    current.amount - minimumUnits < solverGas;
  // Swaps and limit orders below the chain's minimum would cost a solver more gas than they pay.
  const tooSmall =
    rfq || sell.id === buy.id
      ? undefined
      : minimumOrderText(
          orderUsd(
            { amount: Number(amount), usd: sellUsd },
            { amount: Number(output ?? ""), usd: buyUsd },
          ),
          minimumOrderUsd(config),
          networkName(config),
          { symbol: sell.symbol, usd: sellUsd },
        );
  // A market quote well below the reference prices: said before the review, never hidden.
  const belowMarket =
    quoting && !rfq && output !== undefined && output !== ""
      ? belowMarketPercent(
          { amount: Number(amount), usd: sellUsd },
          { amount: Number(output), usd: buyUsd },
        )
      : undefined;
  const balancesKey = positions
    .map((p) => `${balances?.[p.id] ?? ""}/${heldByOrders?.[p.id] ?? ""}`)
    .join();
  // The account and its prices can arrive after the ticket opens. Never change
  // the units of an amount or price the person has already entered.
  const untouched = !amount && !limit && !priceEdited && !picked;
  const initialPair =
    defaultToBalances && untouched && tokenBalances
      ? defaultSwapPair(
          symbols,
          (symbol) => Number(tokenBalances[symbol]),
          (symbol) => prices[symbol]?.usd,
        )
      : undefined;
  const sellSymbol = initialPair?.source ?? sell.symbol;
  const buySymbol = initialPair?.destination ?? buy.symbol;
  // A sync never moves the sale to the other position under the person, unless the one shown
  // is drained: the starting position is chosen once its balances are known, then kept.
  useLayoutEffect(() => {
    const kept =
      started.current?.symbol === sellSymbol ? started.current.id : undefined;
    const nextSell = sellFor(sellSymbol, picked ?? kept);
    if (balances !== undefined)
      started.current = { symbol: sellSymbol, id: nextSell.id };
    const nextBuy = buyFor(buySymbol);
    if (nextSell.id !== sell.id || nextBuy.id !== buy.id)
      select(nextSell, nextBuy, "sync");
  }, [sell.id, buy.id, sellSymbol, buySymbol, earnYield, balancesKey, picked]);
  const changePair = (nextSell: PoolPosition, nextBuy: PoolPosition) => {
    if (nextBuy.symbol !== buy.symbol || nextSell.symbol !== sell.symbol) {
      setLimit("");
      setLimitPrice("");
      setPriceEdited(false);
    }
    select(nextSell, nextBuy, "choose");
  };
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
            aria-pressed={mode === "market"}
            disabled={busy || !marketAvailable}
            onClick={() => setMode("market")}
          >
            {t("Swap")}
          </button>
          <button
            aria-pressed={mode === "limit"}
            disabled={busy}
            onClick={() => setMode("limit")}
          >
            {t("Limit")}
          </button>
          {darkPool && (
            <PrivateQuotesTab
              active={mode === "rfq"}
              disabled={busy}
              onClick={() => {
                setMode("rfq");
                setSettings(false);
              }}
            />
          )}
        </div>
      }
      controls={
        <>
          {quoting && (
            <SwapQuoteRefresh
              seconds={seconds}
              refreshing={loading}
              disabled={busy || loading || !canQuote}
              refresh={refresh}
            />
          )}
          <button
            ref={settingsTrigger}
            type="button"
            className="swap-settings-toggle"
            aria-haspopup={popupType("dialog")}
            aria-label={t("Swap settings")}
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
              disabled={busy}
              close={() => setSettings(false)}
              // A limit order and a hand-set minimum name their own price.
              slippage={quoting || Boolean(rfq)}
              earn={{ value: earnYield, onChange: setEarnYield }}
            />
          )}
        </>
      }
      market={
        mode === "limit" && book
          ? {
              base: sell.symbol,
              quote: buy.symbol,
              price: marketPrice,
              readBook: () =>
                book(sell.symbol as TokenSymbol, buy.symbol as TokenSymbol),
              onPrice: busy
                ? undefined
                : (price) => changePrice(inputNumber(price, 12)),
            }
          : undefined
      }
    >
      {mode === "limit" && (
        <LimitPricePanel
          source={sell.symbol as TokenSymbol}
          destination={buy.symbol as TokenSymbol}
          price={limitPrice}
          market={marketPrice}
          onPrice={changePrice}
          disabled={busy}
        />
      )}
      <SwapAmountCards
        visibility={<TradeVisibility kind={mode} />}
        network={networkName(config)}
        source={sell.symbol as TokenSymbol}
        destination={buy.symbol as TokenSymbol}
        sources={symbols}
        destinations={symbols.filter((symbol) => symbol !== sell.symbol)}
        amount={amount}
        onAmount={(v) => changeAmount(normalizeAmountInput(v))}
        onSource={(symbol) => {
          setPicked(undefined);
          changePair(
            defaultFor(symbol),
            symbol === buy.symbol ? buyFor(sell.symbol) : buy,
          );
        }}
        onDestination={(symbol) => changePair(sell, buyFor(symbol))}
        onReverse={() => {
          setPicked(undefined);
          changePair(defaultFor(buy.symbol), buyFor(sell.symbol));
          setAmount("");
        }}
        prices={prices}
        balances={tokenBalances}
        balance={
          balance !== undefined
            ? formatUnits(balance, sell.decimals)
            : undefined
        }
        balanceFrom={
          opened && balances !== undefined && sellFunds.length > 1
            ? say(fundsName(sell.mode === "idle" ? "idle" : "aave"))
            : undefined
        }
        from={
          splitFunds ? (
            <FundsFrom
              label={t("Sell from")}
              positions={sellFunds}
              chosen={sell.id}
              amount={(units) =>
                formatSwapAmount(units, sell.decimals, sell.symbol, "down")
              }
              onChoose={(p) => choosePosition(p.id)}
              disabled={busy}
            />
          ) : undefined
        }
        held={
          heldByOrders?.[sell.id]
            ? formatSwapAmount(
                heldByOrders[sell.id],
                sell.decimals,
                sell.symbol,
                "nearest",
              )
            : undefined
        }
        onMax={balance !== undefined ? () => sellMax(balance) : undefined}
        output={shownOutput}
        onOutputAmount={
          manual
            ? (v) => {
                const next = normalizeAmountInput(v);
                setLimit(next);
                const rate = Number(next) / Number(amount);
                if (mode === "limit" && rate > 0 && Number.isFinite(rate)) {
                  setPriceEdited(true);
                  setLimitPrice(inputNumber(rate, 12));
                }
              }
            : undefined
        }
        inputUsd={usd(sell.symbol, amount)}
        outputUsd={usd(buy.symbol, output ?? "")}
        outputLoading={loading || Boolean(rfq?.asking)}
        // What the Buy amount is: always after every fee, exact where the fill can't change it.
        outputNote={
          rfq
            ? offer
              ? t("Exact, after fees · maker quote")
              : undefined
            : buy.mode === "aave"
              ? mode === "limit"
                ? t("Exact, after fees · earns yield")
                : manual
                  ? t("At least, after fees · earns yield")
                  : t("Expected after fees · earns yield")
              : mode === "limit"
                ? t("Exact, after fees")
                : manual
                  ? t("At least, after fees")
                  : t("Expected after fees")
        }
        sellNote={
          shortfallNote?.lines.length ? (
            <FundsShortfallNote
              lines={shortfallNote.lines}
              remedies={shortfallNote.remedies}
              onRemedy={remedy}
              disabled={busy}
            />
          ) : (
            proofs && (
              <p className="swap-proofs">
                <InfoTooltip label={t("2 private proofs")} showLabel>
                  {say(TWO_PROOFS_TIP)}
                </InfoTooltip>
                {proofs.use !== undefined && (
                  <>
                    {" · "}
                    <button
                      type="button"
                      className="swap-proofs-use"
                      disabled={busy}
                      onClick={() => {
                        changeAmount(
                          formatUnits(proofs.use!, sell.decimals).replace(
                            /\.0$/,
                            "",
                          ),
                        );
                      }}
                    >
                      {t("Use {amount} for 1", {
                        amount: formatSwapAmount(
                          proofs.use,
                          sell.decimals,
                          sell.symbol,
                          "nearest",
                        ),
                      })}
                    </button>
                  </>
                )}
              </p>
            )
          )
        }
        disabled={busy}
      />
      {mode === "limit" && (
        <div className="limit-order-fields">
          <ExpiryChips value={expiry} onChange={setExpiry} disabled={busy} />
          {!relayAvailable && (
            <p className="fine-print">
              {t("Limit order placement is unavailable on this deployment.")}
            </p>
          )}
        </div>
      )}
      {quoting && current && !current.amount && (
        <p role="status" className="fine-print">
          {current.noRoute
            ? t(
                "No solver can fill {sell} → {buy} at this size: no pool on this network quotes it, directly or through WETH or USDC.",
                { sell: sell.symbol, buy: buy.symbol },
              )
            : t("Quote unavailable for this pair. Try refreshing the quote.")}
        </p>
      )}
      {quoting && current?.amount && minimum && market ? (
        // Keep the ticket and its review on the same quote and fee presentation.
        <dl className="swap-breakdown" aria-label={t("How your swap adds up")}>
          <SwapDetail
            label={en`Market quote for ${formatSwapAmount(sellAmount, sell.decimals, sell.symbol, "nearest")} ${sell.symbol}`}
            title={
              reviewAmount(current.amount, buy.decimals, buy.symbol, "nearest")
                .title
            }
          >
            {
              reviewAmount(current.amount, buy.decimals, buy.symbol, "nearest")
                .text
            }
          </SwapDetail>
          {feeTerms(market).map((term) => (
            <SwapDetail key={term.label} label={term.label} title={term.title}>
              {term.value}
            </SwapDetail>
          ))}
          <SwapDetail
            label={en("Expected")}
            title={
              reviewAmount(market.start, buy.decimals, buy.symbol, "nearest")
                .title
            }
          >
            {
              reviewAmount(market.start, buy.decimals, buy.symbol, "nearest")
                .text
            }
          </SwapDetail>
        </dl>
      ) : null}
      {quoting && current?.amount && minimum ? (
        <p className="fine-print swap-receive-least">
          <Rich
            text="You receive at least <strong>{amount} {symbol}</strong> after fees, at {slippage}% max slippage"
            values={{
              // A floor: never shown above what it guarantees.
              amount: formatSwapAmount(
                minimumUnits,
                buy.decimals,
                buy.symbol,
                "down",
              ),
              symbol: buy.symbol,
              slippage,
            }}
            tags={{ strong: (text) => <strong>{text}</strong> }}
          />
        </p>
      ) : null}
      {tightSlippage && solverGas !== undefined && (
        <p role="status" className="fine-print">
          {t(
            "Your slippage leaves less than a solver's gas (about {solverGas} {symbol}), so the swap may not fill. Allow more slippage.",
            {
              solverGas: formatSwapAmount(
                solverGas,
                buy.decimals,
                buy.symbol,
                "up",
              ),
              symbol: buy.symbol,
            },
          )}
        </p>
      )}
      {belowMarket !== undefined && sellAmount > 0n && (
        <p role="alert" className="form-error">
          {belowMarketText(belowMarket)}
        </p>
      )}
      {tooSmall && sellAmount > 0n && (
        <p role="alert" className="form-error">
          {say(tooSmall)}
        </p>
      )}
      {rfq && (
        <div className="dark-pool-details">
          <DarkPoolQuotes
            view={{ ...rfq, askAgain: askMakers }}
            slippage={{
              bps: slippageBps,
              edit: busy ? undefined : () => setSettings(true),
              market: Boolean(quoter),
            }}
            renewals={renewals}
            positions={positions}
            sell={sell}
            buy={buy}
            buyPositions={buyPositions}
            amount={sellAmount}
            size={
              bucket > 0n
                ? {
                    text: `${Number(bucketText).toLocaleString("en-US", {
                      maximumFractionDigits: Math.min(sell.decimals, 20),
                    })} ${sell.symbol}`,
                    rounded: bucket !== sellAmount,
                  }
                : undefined
            }
            disabled={busy}
          />
        </div>
      )}
      <button
        className="button primary swap-page-review"
        disabled={
          busy ||
          (opened &&
            (sell.id === buy.id ||
              sellAmount <= 0n ||
              insufficient ||
              (rfq
                ? !takeable && !canAsk
                : minimumUnits <= 0n ||
                  Boolean(tooSmall) ||
                  (mode === "limit" && !expiryValid))))
        }
        onClick={() =>
          opened && rfq
            ? takeable
              ? reviewQuote()
              : askMakers?.()
            : opened
              ? review(
                  minimum,
                  quoting && current?.amount
                    ? formatUnits(current.amount, buy.decimals)
                    : undefined,
                  quoting && current?.amount && solverGas !== undefined
                    ? formatUnits(solverGas, buy.decimals)
                    : undefined,
                  belowMarket,
                )
              : open()
        }
      >
        {!opened
          ? t("Open account")
          : watchingOwnHold && insufficient
            ? t("Swap in progress")
            : insufficient
              ? shortfall?.over || sellFunds.length < 2
                ? t("Insufficient {symbol} balance", { symbol: sell.symbol })
                : t("Insufficient {symbol} · {position} balance", {
                    symbol: sell.symbol,
                    position: say(fundsName(shortfall!.chosen.mode)),
                  })
              : mode === "limit"
                ? t("Review limit order")
                : rfq
                  ? rfq.asking
                    ? t("Getting best quote…")
                    : takeable
                      ? t("Review trade")
                      : t("Get best quote")
                  : t("Review swap")}
      </button>
      {busy && waiting && (
        <p className="swap-waiting" role="status">
          <LoaderCircle
            size={14}
            className="swap-waiting-spin"
            aria-hidden="true"
          />
          <span>{waiting}</span>
        </p>
      )}
      <SwapPrivacyNote />
    </SwapTicket>
  );
}
