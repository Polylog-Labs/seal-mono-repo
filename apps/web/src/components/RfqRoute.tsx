import { useEffect, useState } from "react";
import { ChevronRight, LockKeyhole, RefreshCw, Users } from "lucide-react";
import type { BigNumberish } from "ethers";
import {
  amountPlaces,
  formatTokenAmount,
  type AmountRounding,
} from "../token-amount";
import type { PoolPosition } from "../types";
import { Modal } from "./Modal";
import type { ActionReviewDetails } from "./FundsReview";
import type { TokenSymbol } from "../types";
import {
  ASK_AGAIN,
  MAKER_SKIP_REFUSALS,
  RFQ_ASK_MAKERS,
  checkQuotes,
  chosenMakers,
  countdown,
  darkPoolText,
  offerLive,
  outsideSlippageText,
  pairListings,
  percentText,
  routeAmount,
  usableUntil,
  type ListedMaker,
  type QuoteDisplay,
  type MakerChoice,
  type MakerOffer,
  type QuoteCheck,
} from "../rfq-route";
import { takesQuote, useRfqProgress, type RfqProgress } from "../rfq-progress";
import { receiveTerms, reviewAmount } from "../order-terms";
import { quoteNet, type TradeReceive } from "../trade-receive";
import { RfqSteps } from "./RfqSteps";
import { en, plural, say, t } from "../../../shared/i18n/core";
import "./rfq-route.css";

/** Where anyone can read how to run a maker. */
export const RUN_A_MAKER_URL = "https://docs.sealpool.app/maker/";

export const shortAddress = (address: string) =>
  address.length > 16 ? `${address.slice(0, 6)}…${address.slice(-4)}` : address;

/** "All makers", "2 makers", "0x12ab…cdef". */
export function makerChoiceLabel(choice: MakerChoice) {
  return choice.kind === "all"
    ? t("All makers")
    : choice.kind === "one"
      ? shortAddress(choice.maker)
      : plural(choice.makers.length, "# maker", "# makers");
}

/** Seconds left until `until` (unix seconds), ticking; "Expired" after. */
export function RouteCountdown({ until }: { until: number }) {
  const [now, setNow] = useState(() => Date.now() / 1000);
  useEffect(() => {
    const timer = setInterval(() => setNow(Date.now() / 1000), 1000);
    return () => clearInterval(timer);
  }, [until]);
  const left = until - now;
  return (
    <time
      className={`swap-route-countdown${left <= 0 ? " is-expired" : ""}`}
      aria-label={t("Quote valid for")}
    >
      {left > 0 ? countdown(left) : t("Expired")}
    </time>
  );
}

/**
 * How long a quote holds: its countdown, or "Accepted" once it is being taken, so a quote whose
 * trade is settling never reads as expired. `requestId` narrows the match to one round.
 */
export function QuoteValidity({
  offer,
  requestId,
}: {
  offer: Pick<MakerOffer, "maker" | "validUntil" | "buyShares">;
  requestId?: string;
}) {
  const progress = useRfqProgress();
  return takesQuote(progress, offer, requestId) ? (
    <span className="swap-route-countdown is-accepted">{t("Accepted")}</span>
  ) : (
    <RouteCountdown until={usableUntil(offer)} />
  );
}

/**
 * What the review calls the row `QuoteValidity` fills: "Quote valid for" beside its countdown, and
 * "Quote" beside "Accepted", which is no length of time.
 */
export function QuoteValidityLabel({
  offer,
  requestId,
}: {
  offer: Pick<MakerOffer, "maker" | "validUntil" | "buyShares">;
  requestId?: string;
}) {
  const progress = useRfqProgress();
  return takesQuote(progress, offer, requestId)
    ? t("Quote", undefined, "row")
    : t("Quote valid for");
}

const amount = (
  value: BigNumberish,
  decimals: number,
  symbol: string,
  rounding: AmountRounding,
) => formatTokenAmount(BigInt(value), decimals, symbol, rounding);

/** "USDC → WETH", with Aave positions marked. */
function pairText(
  positions: readonly PoolPosition[],
  sell: string,
  buy: string,
) {
  const find = (id: string) =>
    positions.find((p) => p.id.toLowerCase() === id.toLowerCase());
  const name = (p?: PoolPosition) =>
    p ? `${p.symbol}${p.mode === "aave" ? " (Aave)" : ""}` : t("Unknown");
  return `${name(find(sell))} → ${name(find(buy))}`;
}

/** What a listing accepts, in the sold token. */
export function listingSize(
  listing: Pick<ListedMaker, "minShares" | "maxShares">,
  position?: Pick<PoolPosition, "symbol" | "decimals"> &
    Partial<Pick<PoolPosition, "id" | "mode">>,
) {
  if (!position) return undefined;
  const shareDecimals =
    position.decimals +
    (position.id?.length === 66 && position.mode === "idle" ? 0 : 6);
  const smallest =
    10n **
    BigInt(
      shareDecimals -
        Math.min(amountPlaces(position.symbol), position.decimals),
    );
  // The bounds of what the maker takes: never shown wider than they are.
  const min =
    listing.minShares >= smallest
      ? amount(listing.minShares, shareDecimals, position.symbol, "up")
      : undefined;
  // Anything above a trillion tokens is no limit at all.
  if (listing.maxShares >= 10n ** BigInt(shareDecimals + 12))
    return min
      ? t("From {min} {symbol}", { min, symbol: position.symbol })
      : t("Any size");
  const max = `${amount(listing.maxShares, shareDecimals, position.symbol, "down")} ${position.symbol}`;
  return min ? `${min} – ${max}` : t("Up to {max}", { max });
}

export function refusalText(count: number) {
  return count === 0
    ? t("No refusals")
    : count >= MAKER_SKIP_REFUSALS
      ? plural(
          count,
          "{count} refusal · skipped",
          "{count} refusals · skipped",
          { count },
        )
      : plural(count, "{count} refusal", "{count} refusals", { count });
}

/**
 * The verified makers, in the side dock: what each quotes, how often it has
 * refused this device, and which of them a request for private quotes may go to.
 */
export function RfqMakersPanel({
  makers,
  positions,
  refusals,
  choice,
  onChoice,
  close,
}: {
  makers: readonly ListedMaker[];
  positions: readonly PoolPosition[];
  /** Refusals per maker, by lowercase address. */
  refusals: Record<string, number>;
  choice: MakerChoice;
  onChoice: (choice: MakerChoice) => void;
  close: () => void;
}) {
  const asked = new Set(
    chosenMakers(makers, choice, refusals).map((m) => m.maker.toLowerCase()),
  );
  const list = choice.kind === "list" ? choice.makers : [];
  const toggle = (maker: string, on: boolean) => {
    const rest = list.filter((m) => m.toLowerCase() !== maker.toLowerCase());
    onChoice({ kind: "list", makers: on ? [...rest, maker] : rest });
  };
  return (
    <Modal
      title={t("Makers")}
      compact
      close={close}
      className="rfq-makers-panel"
    >
      <div className="rfq-makers">
        <div
          className="segmented-control"
          role="group"
          aria-label={t("Ask which makers")}
        >
          {(
            [
              ["all", t("All makers")],
              ["list", t("My list")],
              ["one", t("One maker")],
            ] as const
          ).map(([kind, text]) => (
            <button
              type="button"
              key={kind}
              aria-pressed={choice.kind === kind}
              onClick={() =>
                onChoice(
                  kind === "all"
                    ? { kind }
                    : kind === "list"
                      ? {
                          kind,
                          makers:
                            choice.kind === "one"
                              ? [choice.maker]
                              : makers.map((m) => m.maker),
                        }
                      : {
                          kind,
                          maker:
                            choice.kind === "one"
                              ? choice.maker
                              : (choice.kind === "list" && choice.makers[0]) ||
                                makers[0]?.maker ||
                                "",
                        },
                )
              }
            >
              {text}
            </button>
          ))}
        </div>
        <ul className="rfq-maker-list" aria-label={t("Listed makers")}>
          {makers.map((listing) => {
            const key = listing.maker.toLowerCase();
            const count = refusals[key] ?? 0;
            const sold = [
              ...new Set(
                listing.pairs.map((p) => p.sellPosition.toLowerCase()),
              ),
            ];
            const sizes = sold
              .map((id) =>
                listingSize(
                  listing,
                  positions.find((p) => p.id.toLowerCase() === id),
                ),
              )
              .filter(Boolean);
            const control =
              choice.kind === "list" ? (
                <input
                  type="checkbox"
                  checked={list.some((m) => m.toLowerCase() === key)}
                  onChange={(event) =>
                    toggle(listing.maker, event.currentTarget.checked)
                  }
                  aria-label={t("Ask {maker}", {
                    maker: shortAddress(listing.maker),
                  })}
                />
              ) : choice.kind === "one" ? (
                <input
                  type="radio"
                  name="rfq-maker"
                  checked={choice.maker.toLowerCase() === key}
                  onChange={() =>
                    onChoice({ kind: "one", maker: listing.maker })
                  }
                  aria-label={t("Ask only {maker}", {
                    maker: shortAddress(listing.maker),
                  })}
                />
              ) : undefined;
            return (
              <li
                key={key}
                className={asked.has(key) ? undefined : "is-skipped"}
              >
                <label>
                  {control}
                  <span className="rfq-maker-body">
                    <span className="rfq-maker-head">
                      <strong title={listing.maker}>
                        {shortAddress(listing.maker)}
                      </strong>
                      <span
                        className={`rfq-maker-score${count ? " has-refusals" : ""}`}
                      >
                        {refusalText(count)}
                      </span>
                    </span>
                    <small>
                      {listing.pairs
                        .map((p) =>
                          pairText(positions, p.sellPosition, p.buyPosition),
                        )
                        .join(" · ")}
                    </small>
                    {sizes.length > 0 && (
                      <small>{[...new Set(sizes)].join(" · ")}</small>
                    )}
                  </span>
                </label>
              </li>
            );
          })}
        </ul>
        <p className="fine-print">
          {t(
            "Only the selected trading desks receive the pair and rounded size. Up to {makers} desks are chosen at random per request.",
            {
              makers: RFQ_ASK_MAKERS,
            },
          )}
        </p>
      </div>
    </Modal>
  );
}

/** One line under the tabs: what Private quotes are for, and their catch. */
export function DarkPoolIntro() {
  return (
    <p className="dark-pool-intro">
      <LockKeyhole size={14} aria-hidden="true" />
      <span>
        {t(
          "Maximum privacy: a maker pays you in one private transaction; assets and amounts never show onchain.",
        )}
      </span>
    </p>
  );
}

/** What the Private quotes tab knows about the ticket's sale. */
export interface DarkPoolView {
  /** The maker directory has answered. */
  loaded: boolean;
  /** Makers quoting now, signed for this deployment. */
  makers: readonly ListedMaker[];
  /** An account is open, so makers can be asked. */
  account: boolean;
  asking: boolean;
  result?: QuoteDisplay;
  /** The quote chosen; the best live one unless another was picked. */
  selected?: MakerOffer;
  pick: (maker: string) => void;
  /** "Get best quote" and "Ask again": asks makers now. Nothing is asked without it. With
   * `renew`, the quote under review ran out: the same makers are asked, and the new quotes are
   * held to the same reference. Absent while a trade runs. */
  askAgain?: (renew?: boolean) => void;
  openMakers: () => void;
  /** Switch to the Swap tab, keeping the amount; absent when Swap is unavailable. */
  useSwap?: () => void;
  /** The relay fee as text, from shares of the sold position. */
  fee: (shares: bigint) => string;
  /** Opted in for this trade: if the relayer stalls, the connected wallet settles the pair,
   * which links it to the trade. Off by default; absent without a connected wallet. */
  walletFallback?: { on: boolean; set: (on: boolean) => void };
}

/** Max slippage on the Private quotes tab, and what it is measured against. */
export interface DarkPoolSlippage {
  /** Basis points; undefined while the setting is not a valid percentage. */
  bps?: number;
  /** Opens the ticket's settings, where max slippage is set. */
  edit?: () => void;
  /** This network has a market quoter: its quote is the reference whenever it answers. */
  market: boolean;
}

/** A round's quotes held to max slippage, or undefined before quotes or without a valid setting. */
export function darkPoolCheck(
  result: QuoteDisplay | undefined,
  slippage: Pick<DarkPoolSlippage, "bps"> | undefined,
  now = Date.now() / 1000,
): QuoteCheck | undefined {
  return result?.phase === "quoted" && slippage?.bps !== undefined
    ? checkQuotes(result.offers, result.reference, slippage.bps, now)
    : undefined;
}

/** One line: max slippage, the way to change it, and what it is measured against. */
function SlippageLine({
  slippage,
  check,
  buy,
  disabled,
}: {
  slippage: DarkPoolSlippage;
  check?: QuoteCheck;
  buy: Pick<PoolPosition, "symbol" | "decimals">;
  disabled: boolean;
}) {
  const reference = check?.reference;
  const text =
    slippage.bps === undefined
      ? t("Enter a max slippage of 0–99.99%, with at most two decimals.")
      : reference
        ? reference.source === "market"
          ? t("Measured against the market quote on Swap: {amount} {symbol}.", {
              amount: routeAmount(
                reference.amount,
                buy.decimals,
                buy.symbol,
                "nearest",
              ),
              symbol: buy.symbol,
            })
          : slippage.market
            ? t(
                "Measured against the best maker quote when you asked: {amount} {symbol}. The market had no quote for this size.",
                {
                  amount: routeAmount(
                    reference.amount,
                    buy.decimals,
                    buy.symbol,
                    "nearest",
                  ),
                  symbol: buy.symbol,
                },
              )
            : t(
                "Measured against the best maker quote when you asked: {amount} {symbol}. This network has no market quote.",
                {
                  amount: routeAmount(
                    reference.amount,
                    buy.decimals,
                    buy.symbol,
                    "nearest",
                  ),
                  symbol: buy.symbol,
                },
              )
        : slippage.market
          ? t(
              "Measured against the market quote on Swap for the same size, or the best maker quote if the market has none.",
            )
          : t(
              "Measured against the best maker quote: this network has no market quote.",
            );
  const value = slippage.bps === undefined ? "—" : percentText(slippage.bps);
  return (
    <p className="dark-pool-slippage">
      <span className="dark-pool-slippage-head">
        <span>{t("Max slippage")}</span>
        {slippage.edit ? (
          <button
            type="button"
            className="text-button"
            onClick={slippage.edit}
            disabled={disabled}
            aria-label={t("Max slippage {value}. Change", { value })}
          >
            {value}
          </button>
        ) : (
          <strong>{value}</strong>
        )}
      </span>
      <small className={slippage.bps === undefined ? "form-error" : undefined}>
        {text}
      </small>
    </p>
  );
}

/**
 * The private quotes for the ticket's sale, and the makers behind them: before
 * anything is asked, the size makers will be asked for and the max slippage a
 * quote is held to; then each verified quote with what it pays, its maker, how
 * long it holds and the relay fee; or, plainly, why none is taken, with the way
 * to Swap.
 */
export function DarkPoolQuotes({
  view,
  positions,
  sell,
  buy,
  buyPositions,
  amount: entered,
  size,
  slippage,
  renewals = 0,
  disabled = false,
}: {
  view: DarkPoolView;
  positions: readonly PoolPosition[];
  sell: PoolPosition;
  /** The ticket's buy position: its symbol and decimals name what arrives. */
  buy: PoolPosition;
  /** Ids of the positions that may receive, preferred first. */
  buyPositions: readonly string[];
  /** Units of the sold token on the ticket. */
  amount: bigint;
  /** The size "Get best quote" asks for, as text ("1,200 USDC"), and whether it was rounded. */
  size?: { text: string; rounded: boolean };
  /** Max slippage: a quote paying less than the reference allows is never taken. */
  slippage?: DarkPoolSlippage;
  /** Automatic re-asks since the last "Get best quote" (`RFQ_RENEWALS` at most). */
  renewals?: number;
  disabled?: boolean;
}) {
  const { makers, result } = view;
  const progress = useRfqProgress();
  if (!view.loaded)
    return (
      <p className="dark-pool-status" role="status">
        <RefreshCw size={13} className="swap-loading-icon" aria-hidden="true" />
        <span>{t("Loading makers…")}</span>
      </p>
    );
  if (!makers.length)
    return (
      <div className="dark-pool-empty" role="status">
        <Users size={18} aria-hidden="true" />
        <p>
          {t("No makers are quoting right now.")}{" "}
          <a href={RUN_A_MAKER_URL} target="_blank" rel="noreferrer">
            {t("Anyone can run a maker →")}
          </a>
        </p>
      </div>
    );
  const offers = result?.phase === "quoted" ? result.offers : [];
  const requestId =
    result?.phase === "quoted" ? result.round?.request?.id : undefined;
  /** The quote being taken: it holds while its trade is proved and settled. */
  const taken = offers.find((offer) => takesQuote(progress, offer, requestId));
  const live = offers.filter((offer) => offerLive(offer) || offer === taken);
  const check = darkPoolCheck(result, slippage);
  /** Live quotes, none within max slippage: the notice says so and holds the actions. */
  const outside = Boolean(check?.best && !check.offer);
  const priced = (value: bigint, position: string) => {
    const into =
      positions.find((p) => p.id.toLowerCase() === position.toLowerCase()) ??
      buy;
    return `${routeAmount(value, into.decimals, into.symbol, "nearest")} ${into.symbol}`;
  };
  const swapButton = view.useSwap && (
    <button
      type="button"
      className="button secondary dark-pool-switch"
      onClick={view.useSwap}
      disabled={disabled}
    >
      {t("Use Swap")}
    </button>
  );
  const askAgain = view.askAgain;
  const askButton = askAgain && (
    <button
      type="button"
      className="text-button"
      onClick={() => askAgain()}
      disabled={disabled}
    >
      {t("Ask again")}
    </button>
  );
  const notice = (text: string, again: boolean, makersButton = false) => (
    <div className="dark-pool-notice" role="alert">
      <p>{text}</p>
      <div className="dark-pool-actions">
        {swapButton}
        {again && askButton}
        {makersButton && (
          <button
            type="button"
            className="text-button"
            onClick={view.openMakers}
            disabled={disabled}
          >
            {t("Choose makers")}
          </button>
        )}
      </div>
    </div>
  );
  const status =
    entered <= 0n ? null : !view.account ? (
      <p className="dark-pool-status" role="status">
        <span>{t("Open your account to ask makers for quotes.")}</span>
      </p>
    ) : view.asking ? (
      <p className="dark-pool-status" role="status">
        <RefreshCw size={13} className="swap-loading-icon" aria-hidden="true" />
        <span>
          {renewals > 0
            ? t(
                "The quote ran out during review. Asking the same makers again…",
              )
            : t("Asking makers for quotes…")}
        </span>
      </p>
    ) : result?.phase === "none" ? (
      notice(
        say(darkPoolText(result.why)),
        ASK_AGAIN.has(result.why),
        result.why === "chosen",
      )
    ) : !result ? (
      <p className="dark-pool-status dark-pool-ask" role="status">
        <span>
          {size
            ? t(
                "Get best quote asks up to {makers} makers, picked at random, for {size}, and takes the best quote within your max slippage.",
                { makers: RFQ_ASK_MAKERS, size: size.text },
              )
            : t(
                "Get best quote asks up to {makers} makers, picked at random, and takes the best quote within your max slippage.",
                { makers: RFQ_ASK_MAKERS },
              )}
          {size?.rounded &&
            ` ${t("Sizes are rounded down to two significant figures, so your exact amount isn’t shared.")}`}{" "}
          {t("Nothing is sent before you ask.")}
        </span>
      </p>
    ) : offers.length ? (
      <>
        {outside && check && slippage?.bps !== undefined && (
          <div className="dark-pool-notice dark-pool-outside" role="alert">
            <p>
              {say(
                outsideSlippageText(check, slippage.bps, (value) =>
                  priced(value, check.best!.buyPosition),
                ),
              )}
            </p>
            <div className="dark-pool-actions">
              {swapButton}
              {askButton}
              {slippage.edit && (
                <button
                  type="button"
                  className="text-button"
                  onClick={slippage.edit}
                  disabled={disabled}
                >
                  {t("Change slippage")}
                </button>
              )}
            </div>
          </div>
        )}
        <fieldset className="dark-pool-quotes" disabled={disabled}>
          <legend>
            <span>{plural(offers.length, "# quote", "# quotes")}</span>
            {!outside && askButton}
          </legend>
          <ul>
            {offers.map((offer, index) => {
              const into =
                positions.find(
                  (p) => p.id.toLowerCase() === offer.buyPosition.toLowerCase(),
                ) ?? buy;
              // What lands after every fee: the relayer's comes off only when paid from it.
              const received = routeAmount(
                quoteNet(offer),
                into.decimals,
                into.symbol,
                "nearest",
              );
              const usable = offerLive(offer) || offer === taken;
              // Below max slippage: shown, never taken.
              const below = Boolean(check && offer.buyAssets < check.floor);
              const picked =
                !below &&
                view.selected?.maker.toLowerCase() ===
                  offer.maker.toLowerCase();
              return (
                <li
                  key={offer.maker}
                  className={`${picked ? "is-picked" : ""}${usable ? "" : " is-expired"}${below ? " is-outside" : ""}`.trim()}
                >
                  <label>
                    <input
                      type="radio"
                      name="dark-pool-quote"
                      checked={picked}
                      disabled={!usable || below}
                      onChange={() => view.pick(offer.maker)}
                      aria-label={t("{received} {symbol} from {maker}", {
                        received,
                        symbol: into.symbol,
                        maker: shortAddress(offer.maker),
                      })}
                    />
                    <span className="dark-pool-quote-body">
                      <span className="dark-pool-quote-head">
                        <strong>
                          {received} {into.symbol}
                        </strong>
                        {index === 0 && offers.length > 1 && (
                          <span className="dark-pool-best">{t("Best")}</span>
                        )}
                        {below && (
                          <span className="dark-pool-limit">
                            {t("Outside slippage")}
                          </span>
                        )}
                      </span>
                      <small>
                        <span className="dark-pool-maker" title={offer.maker}>
                          {shortAddress(offer.maker)}
                        </span>
                        {offer.costs && offer.costs.network > 0n && (
                          <>
                            {" · "}
                            {t("Network cost")}{" "}
                            {amount(
                              offer.costs.network,
                              into.decimals,
                              into.symbol,
                              "up",
                            )}{" "}
                            {into.symbol}
                          </>
                        )}
                        {offer.costs && offer.costs.spread > 0n && (
                          <>
                            {" · "}
                            {t("Spread")}{" "}
                            {amount(
                              offer.costs.spread,
                              into.decimals,
                              into.symbol,
                              "up",
                            )}{" "}
                            {into.symbol}
                          </>
                        )}
                        {offer.feeShares > 0n && (
                          <>
                            {" · "}
                            {t("Fee")} {view.fee(offer.feeShares)}
                          </>
                        )}
                      </small>
                    </span>
                    <QuoteValidity offer={offer} requestId={requestId} />
                  </label>
                </li>
              );
            })}
          </ul>
          {!live.length && (
            <p className="dark-pool-expired" role="status">
              {t("These quotes expired. Ask again for new ones.")}
            </p>
          )}
          {view.walletFallback && (
            <label className="dark-pool-wallet-fallback">
              <input
                type="checkbox"
                checked={view.walletFallback.on}
                onChange={(event) =>
                  view.walletFallback!.set(event.target.checked)
                }
              />
              <span>
                <strong>
                  {t("If the relayer stalls, settle from my wallet")}
                </strong>
                <small>
                  {t(
                    "Settling from your wallet links it to this trade, publicly. Off: if the relayer doesn’t settle, nothing is traded.",
                  )}
                </small>
              </span>
            </label>
          )}
        </fieldset>
      </>
    ) : null;
  const listed = new Set(
    pairListings(makers, sell.id, buyPositions).map((l) =>
      l.maker.toLowerCase(),
    ),
  );
  return (
    <>
      {slippage && entered > 0n && view.account && (
        <SlippageLine
          slippage={slippage}
          check={check}
          buy={buy}
          disabled={disabled}
        />
      )}
      {status}
      <section className="dark-pool-makers" aria-label={t("Makers")}>
        <div className="dark-pool-makers-head">
          <span>
            {plural(makers.length, "# maker listed", "# makers listed")}
          </span>
          <button
            type="button"
            className="text-button"
            onClick={view.openMakers}
            disabled={disabled}
          >
            {t("Makers")}
            <ChevronRight size={14} aria-hidden="true" />
          </button>
        </div>
        <ul>
          {makers.map((listing) => (
            <li key={listing.maker.toLowerCase()}>
              <span className="dark-pool-maker" title={listing.maker}>
                {shortAddress(listing.maker)}
              </span>
              <span>
                {listed.has(listing.maker.toLowerCase())
                  ? listingSize(listing, sell)
                  : t("Doesn’t quote {sell} → {buy}", {
                      sell: sell.symbol,
                      buy: buy.symbol,
                    })}
              </span>
            </li>
          ))}
        </ul>
      </section>
    </>
  );
}

/** In the dock after a maker didn't settle: what happened, and Swap one click away. */
export function MakerFailedNotice({
  text,
  useSwap,
  progress,
  disabled = false,
}: {
  text: string;
  useSwap?: () => void;
  /** The trade's steps, the one it stopped at marked. */
  progress?: RfqProgress;
  disabled?: boolean;
}) {
  return (
    <div className="maker-failed">
      {progress?.failed && <RfqSteps progress={progress} />}
      <p className="position-request-copy" role="alert">
        {say(text)}
      </p>
      {useSwap && (
        <button
          type="button"
          className="button primary full-width"
          disabled={disabled}
          onClick={useSwap}
        >
          {t("Use Swap")}
        </button>
      )}
    </div>
  );
}

/**
 * A private-quote trade's review, in place of an order's terms: the trade's arithmetic (what the
 * maker pays, the relayer's fee and the token it is charged in, then in bold exactly what you
 * receive after every fee), the maker and the quote's countdown. Nothing is traded if the maker
 * doesn't settle.
 */
export function darkPoolReview<T extends ActionReviewDetails>(
  base: T,
  view: {
    offer: MakerOffer;
    symbol: TokenSymbol;
    /** The bought token's decimals. */
    decimals: number;
    /** What the trade pays and charges, after every fee (`rfqReceive`). */
    receive: TradeReceive;
    /** The position the maker pays into, e.g. "WETH · Idle". */
    into: string;
    /** The position the ticket chose, when the maker pays into another. */
    chosen?: string;
    /** The user opted in to settle from their wallet if the relayer stalls. */
    walletFallback?: boolean;
  },
): T {
  const { offer } = view;

  const received = reviewAmount(
    view.receive.net,
    view.decimals,
    view.symbol,
    "nearest",
  );
  return {
    ...base,
    summaryTitle: en("Trade terms"),
    steps: undefined,
    receive: {
      symbol: view.symbol,
      amount: received.text,
      ...(received.title ? { title: received.title } : {}),
      label: en("You receive"),
    },
    details: [
      ...base.details.filter((row) => row.label !== "Receive into"),
      { label: en("Receive into"), value: view.into },
    ],
    note:
      view.chosen && view.chosen !== view.into
        ? en`A maker pays exactly this in one private transaction. If it doesn’t, nothing is traded. The maker pays into ${view.into}, not ${view.chosen}.`
        : en(
            "A maker pays exactly this in one private transaction. If it doesn’t, nothing is traded.",
          ),
    terms: [
      ...receiveTerms(view.receive, {
        symbol: view.symbol,
        decimals: view.decimals,
      }),
      {
        label: en("Maker"),
        value: <span title={offer.maker}>{shortAddress(offer.maker)}</span>,
      },
      {
        label: en("Quote valid for"),
        name: <QuoteValidityLabel offer={offer} />,
        value: <QuoteValidity offer={offer} />,
      },
      {
        label: en("Network gas"),
        value: view.walletFallback
          ? en("Paid by the relayer, or by your wallet if it stalls")
          : en("Paid by the relayer"),
      },
    ],
  };
}
