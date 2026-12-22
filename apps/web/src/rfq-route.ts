import { en } from "../../shared/i18n/core";
import { formatTokenAmount, type AmountRounding } from "./token-amount";
import type { Config } from "./types";

/**
 * The Swap page's Private quotes tab: makers' private quotes, asked only when
 * the user presses "Get best quote", for the ticket's amount rounded into a size
 * bucket, and only of a few makers picked at random. The best quote within the
 * user's max slippage of a reference price is taken for review at once; one that
 * runs out during the review is asked for again, of the same makers. A maker
 * quote is exact and settles in one private transaction; the tab never falls
 * back to the public market. Everything here is pure so it can be tested without
 * a relayer.
 */

/** Which listed makers a request goes to. */
export type MakerChoice =
  | { kind: "all" }
  | { kind: "list"; makers: string[] }
  | { kind: "one"; maker: string };

/** A maker this device has this many refusals for is left out of "All makers". */
export const MAKER_SKIP_REFUSALS = 3;
/** A quote needs this long left to be taken: the leg is proved before it is sent. */
export const RFQ_ACCEPT_ALLOWANCE_SECONDS = 15;
/** How long makers get to answer a request. */
export const RFQ_QUOTE_TIMEOUT_MS = 8_000;
/** How long to wait for the maker's leg once ours is sent. */
export const RFQ_LEG_TIMEOUT_MS = 120_000;
/**
 * How many makers one request goes to, at most. Each maker asked learns the pair and size, so a
 * request goes to a few of the makers that quote the sale, picked at random afresh each time,
 * never to every listed maker at once. Each gets its own receive precommitment. The words rebuild
 * only `RFQ_DESKS - 1` of them per note sold (the SDK's `rfqReceive`), so fewer makers leave more
 * asks before one is saved in the account instead.
 */
export const RFQ_ASK_MAKERS = 3;
/** Significant figures a requested size keeps (`rfqSizeBucket`). */
export const RFQ_SIZE_DIGITS = 2;
/**
 * How many times a quote that runs out while it is reviewed is asked for again, by itself, before
 * the user has to press "Get best quote" once more. Each renewal asks only the makers already asked
 * and holds the new quotes to the same reference price and max slippage.
 */
export const RFQ_RENEWALS = 2;

/**
 * The size makers are asked for: the ticket's amount, in the sold token's smallest units, rounded
 * down to `RFQ_SIZE_DIGITS` significant figures (1,234.56 USDC is asked as 1,200; 0.01234 WETH as
 * 0.012). An exact amount would be a fingerprint a maker could match against a deposit or a later
 * withdrawal; a bucket is shared by many requests. Down, never up: the trade never sells more than
 * was entered or is held, and the at most ~9% left over stays in the account. The ticket shows the
 * rounded size before anything is sent.
 */
export function rfqSizeBucket(assets: bigint): bigint {
  if (assets <= 0n) return 0n;
  const digits = assets.toString().length;
  if (digits <= RFQ_SIZE_DIGITS) return assets;
  const unit = 10n ** BigInt(digits - RFQ_SIZE_DIGITS);
  return (assets / unit) * unit;
}

/** A uniform integer in [0, n), from the platform's CSPRNG (rejection sampling, no modulo bias). */
export function randomBelow(n: number): number {
  if (!Number.isSafeInteger(n) || n <= 0 || n > 2 ** 32)
    throw new RangeError("randomBelow needs 1 ≤ n ≤ 2^32");
  const limit = Math.floor(2 ** 32 / n) * n;
  const word = new Uint32Array(1);
  for (;;) {
    crypto.getRandomValues(word);
    if (word[0] < limit) return word[0] % n;
  }
}

/**
 * At most `count` of `listings`, chosen uniformly at random (a partial Fisher–Yates shuffle), in
 * their listed order. Fewer than `count`: all of them.
 */
export function pickMakers<T>(
  listings: readonly T[],
  count = RFQ_ASK_MAKERS,
  random: (n: number) => number = randomBelow,
): T[] {
  if (listings.length <= count) return [...listings];
  const index = listings.map((_, i) => i);
  for (let i = 0; i < count; i++) {
    const j = i + random(index.length - i);
    [index[i], index[j]] = [index[j], index[i]];
  }
  return index
    .slice(0, count)
    .sort((a, b) => a - b)
    .map((i) => listings[i]);
}

const same = (a: string, b: string) => a.toLowerCase() === b.toLowerCase();
const preferenceScope = (config: Config) =>
  `${config.chainId}:${config.local ? config.deploymentId : config.pool.toLowerCase()}`;
const makersKey = (config: Config) =>
  `seal:swap-makers:v1:${preferenceScope(config)}`;

const isAddress = (value: unknown): value is string =>
  typeof value === "string" && /^0x[\da-f]{40}$/i.test(value);

export function readMakerChoice(config: Config): MakerChoice {
  try {
    const saved = JSON.parse(localStorage.getItem(makersKey(config)) ?? "null");
    if (saved?.kind === "one" && isMakerId(saved.maker))
      return { kind: "one", maker: saved.maker };
    if (
      saved?.kind === "list" &&
      Array.isArray(saved.makers) &&
      saved.makers.length <= 64 &&
      saved.makers.every(isMakerId)
    )
      return { kind: "list", makers: saved.makers };
  } catch {
    /* Unreadable: the default applies. */
  }
  return { kind: "all" };
}

export function saveMakerChoice(config: Config, choice: MakerChoice) {
  try {
    if (choice.kind === "all") localStorage.removeItem(makersKey(config));
    else localStorage.setItem(makersKey(config), JSON.stringify(choice));
  } catch {
    /* A preference only. */
  }
}

/** A maker's refusal, kept in the encrypted account: the evidence file and who it counts against. */
export interface RfqRefusalRecord {
  /** The request id. */
  id: string;
  /** The quote signer. */
  maker: string;
  /** Milliseconds since the epoch. */
  at: number;
  /** `RfqClient.exportRefusal` output; anyone can check it offline. */
  evidence: string;
}
export const MAX_RFQ_REFUSALS = 100;

/** Refusals per maker, by lowercase address. Malformed records are ignored. */
export function refusalCounts(
  records: readonly RfqRefusalRecord[] | undefined,
): Record<string, number> {
  const counts: Record<string, number> = {};
  for (const record of records ?? [])
    if (isAddress(record?.maker)) {
      const key = record.maker.toLowerCase();
      counts[key] = (counts[key] ?? 0) + 1;
    }
  return counts;
}

/** Adds a refusal once per request, newest last, keeping the latest `MAX_RFQ_REFUSALS`. */
export function addRefusal(
  records: readonly RfqRefusalRecord[] | undefined,
  record: RfqRefusalRecord,
): RfqRefusalRecord[] {
  const rest = (records ?? []).filter((r) => r.id !== record.id);
  return [...rest, record].slice(-MAX_RFQ_REFUSALS);
}

/** Both devices' refusals, once each. */
export function mergeRfqRefusals(
  current: readonly RfqRefusalRecord[] | undefined,
  restored: readonly RfqRefusalRecord[] | undefined,
): RfqRefusalRecord[] | undefined {
  if (!current?.length && !restored?.length)
    return (current ?? restored) ? [] : undefined;
  const byId = new Map<string, RfqRefusalRecord>();
  for (const record of [...(restored ?? []), ...(current ?? [])])
    byId.set(record.id, record);
  return [...byId.values()]
    .sort((a, b) => a.at - b.at)
    .slice(-MAX_RFQ_REFUSALS);
}

export interface ListedMaker {
  maker: string;
  pairs: { sellPosition: string; buyPosition: string; maxShares?: string }[];
  minShares: bigint;
  maxShares: bigint;
}
const isMakerId = (s: unknown): s is string =>
  typeof s === "string" && (/^[a-z0-9_-]{1,32}$/i.test(s) || isAddress(s));

/** The listings a request may go to under `choice`. "All makers" leaves out
 * makers with `MAKER_SKIP_REFUSALS` or more refusals on this device; choosing
 * a maker by name always asks it. A request then goes to `RFQ_ASK_MAKERS` of
 * these at most (`pickMakers`). */
export function chosenMakers<T extends ListedMaker>(
  listings: readonly T[],
  choice: MakerChoice,
  refusals: Record<string, number> = {},
): T[] {
  if (choice.kind === "one")
    return listings.filter((l) => same(l.maker, choice.maker));
  if (choice.kind === "list")
    return listings.filter((l) => choice.makers.some((m) => same(m, l.maker)));
  return listings.filter(
    (l) => (refusals[l.maker.toLowerCase()] ?? 0) < MAKER_SKIP_REFUSALS,
  );
}

/** Listings that quote selling `sellPosition` for any of `buyPositions`, at any size. */
export function pairListings<T extends ListedMaker>(
  listings: readonly T[],
  sellPosition: string,
  buyPositions: readonly string[],
): T[] {
  return listings.filter((l) =>
    l.pairs.some(
      (pair) =>
        same(pair.sellPosition, sellPosition) &&
        buyPositions.some((buy) => same(pair.buyPosition, buy)),
    ),
  );
}

/** The first buy position (in order of preference) some maker quotes for this
 * sale, and those makers. A token's idle and Aave positions are both tried:
 * makers often quote only one. */
export function makerPair<T extends ListedMaker>(
  listings: readonly T[],
  sellPosition: string,
  buyPositions: readonly string[],
  sellShares: bigint,
): { buyPosition: string; makers: T[] } | undefined {
  for (const buyPosition of buyPositions) {
    const makers = listings.filter(
      (l) =>
        sellShares >= l.minShares &&
        l.pairs.some(
          (p) =>
            same(p.sellPosition, sellPosition) &&
            same(p.buyPosition, buyPosition) &&
            (p.maxShares === undefined
              ? sellShares <= l.maxShares
              : typeof p.maxShares === "string" &&
                /^[1-9][0-9]{0,38}$/.test(p.maxShares) &&
                sellShares <= BigInt(p.maxShares)),
        ),
    );
    if (makers.length) return { buyPosition, makers };
  }
  return undefined;
}

/**
 * Whether any listing takes this sale, before anyone is asked: `pair` when no
 * listing quotes the pair, `small` when the size is under every listing's
 * minimum, `large` when it is over a maximum (or between bounds that never
 * meet).
 */
export function makerFit<T extends ListedMaker>(
  listings: readonly T[],
  sellPosition: string,
  buyPositions: readonly string[],
  sellShares: bigint,
): "ok" | "pair" | "small" | "large" {
  const listed = pairListings(listings, sellPosition, buyPositions);
  if (!listed.length) return "pair";
  if (makerPair(listed, sellPosition, buyPositions, sellShares)) return "ok";
  return listed.every((l) => sellShares < l.minShares) ? "small" : "large";
}

/** One maker's verified quote, priced. */
export interface MakerOffer {
  maker: string;
  buyPosition: string;
  buyShares: bigint;
  /** `buyShares` redeemed, in buy-token units: what arrives. */
  buyAssets: bigint;
  /** Additional fee in shares. The hosted flow sets this to zero and reports costs separately. */
  feeShares: bigint;
  /** Position for an additional fee. Defaults to the sell position. */
  feePosition?: string;
  /** The maker’s deductions from the executable price, in the bought token’s units. */
  costs?: { network: bigint; spread: bigint };
  validUntil: number;
}

/** The last second a quote can still be taken: its leg is proved first. */
export const usableUntil = (offer: Pick<MakerOffer, "validUntil">) =>
  offer.validUntil - RFQ_ACCEPT_ALLOWANCE_SECONDS;
export const offerLive = (
  offer: Pick<MakerOffer, "validUntil">,
  now = Date.now() / 1000,
) => usableUntil(offer) > now;

/** Why no maker quote can be shown for a sale. */
export type DarkPoolMiss =
  /** None of the chosen makers is listed. */
  | "chosen"
  | "pair"
  | "small"
  | "large"
  /** Makers were asked; none answered before the timeout. */
  | "unanswered"
  | "networkFee"
  | "unreachable"
  | "fee"
  | "price"
  /** The free notes can't pay the amount in one leg: too few, or too many to spend at once. */
  | "notes"
  /** A quote was accepted and the maker didn't settle. */
  | "failed"
  /** The quote was taken. */
  | "used";

export type QuoteDisplay =
  | {
      phase: "quoted";
      round?: { request: { id: string } };
      offers: MakerOffer[];
      reference?: RfqReference;
    }
  | { phase: "none"; why: DarkPoolMiss };

/** The picked quote, or the best one that can still be taken, or the best. */
export function pickedOffer(
  offers: readonly MakerOffer[],
  picked?: string,
  now = Date.now() / 1000,
): MakerOffer | undefined {
  return (
    (picked && offers.find((offer) => same(offer.maker, picked))) ||
    offers.find((offer) => offerLive(offer, now)) ||
    offers[0]
  );
}

/**
 * What max slippage is measured against. `market`: the Swap tab's market quote (`quoteBestOutput`)
 * for the size makers were asked, read when "Get best quote" was pressed. `makers`: the best maker
 * quote of that first ask, when the market has no quote (no quoter on this network, or a pool too
 * thin to answer). Renewals keep the reference of the first ask, so a re-ask never takes a quote
 * that slipped further than the user allowed.
 */
export interface RfqReference {
  source: "market" | "makers";
  /** Buy-token units the asked size fetches at the reference. */
  amount: bigint;
}

/** The market quote when there is one, else the best of `offers`. */
export function rfqReference(
  offers: readonly Pick<MakerOffer, "buyAssets">[],
  market?: bigint,
): RfqReference | undefined {
  if (market !== undefined && market > 0n)
    return { source: "market", amount: market };
  const best = offers.reduce<bigint | undefined>(
    (most, offer) =>
      most === undefined || offer.buyAssets > most ? offer.buyAssets : most,
    undefined,
  );
  return best !== undefined && best > 0n
    ? { source: "makers", amount: best }
    : undefined;
}

/** The least a quote may pay: the reference less max slippage, as the Swap tab's minimum. */
export function slippageFloor(reference: bigint, slippageBps: number): bigint {
  if (!Number.isInteger(slippageBps) || slippageBps < 0 || slippageBps > 10_000)
    throw new RangeError("Invalid slippage");
  return (reference * BigInt(10_000 - slippageBps)) / 10_000n;
}

/** How far `amount` pays under `reference`, in basis points, rounded up; 0 at or above it. */
export function belowReferenceBps(reference: bigint, amount: bigint): number {
  if (reference <= 0n || amount >= reference) return 0;
  return Number(((reference - amount) * 10_000n + reference - 1n) / reference);
}

/** A round's quotes held to max slippage. */
export interface QuoteCheck {
  reference: RfqReference;
  /** The least a quote may pay (`slippageFloor`). */
  floor: bigint;
  /** The best quote that can still be taken and pays at least `floor`: the one to take. */
  offer?: MakerOffer;
  /** The best quote that can still be taken, within the limit or not. */
  best?: MakerOffer;
}

/**
 * Which of a round's quotes may be taken under `slippageBps` of max slippage: the best live quote
 * that pays at least the reference less the slippage. Offers come best first, so this is the best
 * live quote when it is within the limit, and none otherwise.
 */
export function checkQuotes(
  offers: readonly MakerOffer[],
  reference: RfqReference | undefined,
  slippageBps: number,
  now = Date.now() / 1000,
): QuoteCheck | undefined {
  const against = reference ?? rfqReference(offers);
  if (!against) return undefined;
  const floor = slippageFloor(against.amount, slippageBps);
  const live = offers.filter((offer) => offerLive(offer, now));
  const best = live.reduce<MakerOffer | undefined>(
    (top, offer) => (!top || offer.buyAssets > top.buyAssets ? offer : top),
    undefined,
  );
  return {
    reference: against,
    floor,
    best,
    offer: best && best.buyAssets >= floor ? best : undefined,
  };
}

/** "0.5%", "1.28%". */
export function percentText(bps: number): string {
  return `${(bps / 100).toLocaleString("en-US", { maximumFractionDigits: 2 })}%`;
}

/**
 * Why no quote is taken, when every live quote pays less than max slippage allows: the best price
 * on offer, and how far it is from the reference and past the limit.
 */
export function outsideSlippageText(
  check: Pick<QuoteCheck, "reference" | "best">,
  slippageBps: number,
  amount: (value: bigint) => string,
): string {
  const limit = percentText(slippageBps);
  if (!check.best)
    return en`No quote is within your ${limit} max slippage. Ask again, or use Swap.`;
  const below = belowReferenceBps(check.reference.amount, check.best.buyAssets);
  const best = amount(check.best.buyAssets);
  const past = percentText(Math.max(1, below - slippageBps));
  return check.reference.source === "market"
    ? en`No quote is within your ${limit} max slippage. The best pays ${best}, ${percentText(below)} below the market quote on Swap: ${past} past your limit. Allow more slippage, or use Swap.`
    : en`No quote is within your ${limit} max slippage. The best pays ${best}, ${percentText(below)} below the best maker quote when you asked: ${past} past your limit. Allow more slippage, or use Swap.`;
}

/** What the tab says when no quote can be shown. Plain, and it names the way out. */
export function darkPoolText(why: DarkPoolMiss): string {
  switch (why) {
    case "chosen":
      return en(
        "None of the makers you chose is quoting right now. Choose others, or use Swap.",
      );
    case "pair":
      return en("No maker quotes this pair right now. Use Swap.");
    case "small":
      return en(
        "This is below every maker’s minimum. Try a larger amount, or use Swap.",
      );
    case "large":
    case "unanswered":
      return en(
        "Insufficient maker liquidity for this size. Try a smaller amount, or use Swap.",
      );
    case "networkFee":
      return en(
        "The quoted network fee didn’t pass the wallet’s checks. Ask again, or use Swap.",
      );
    case "unreachable":
      return en("Makers couldn’t be reached. Ask again, or use Swap.");
    case "fee":
      return en(
        "The relayer couldn’t price the trade. Ask again, or use Swap.",
      );
    case "price":
      return en(
        "The makers’ quotes couldn’t be checked. Ask again, or use Swap.",
      );
    case "notes":
      return en(
        "Your free notes can’t pay this amount in one trade. Combine your notes or choose a smaller amount, then ask again.",
      );
    case "failed":
      return en(
        "The maker didn’t settle, so nothing was traded. Ask again, or use Swap.",
      );
    case "used":
      return en("Quote taken. Ask again for a new one.");
  }
}

/** Misses that asking again may change. */
export const ASK_AGAIN: ReadonlySet<DarkPoolMiss> = new Set([
  "unanswered",
  "networkFee",
  "unreachable",
  "fee",
  "price",
  "notes",
  "failed",
  "used",
]);

/** A maker's amount as every token amount shows: "1", "3,500.123456", "0.000312". */
export const routeAmount = (
  value: bigint,
  decimals: number,
  symbol: string,
  rounding: AmountRounding,
): string => formatTokenAmount(value, decimals, symbol, rounding);

/** "1:05", "0:09". */
export function countdown(seconds: number): string {
  const left = Math.max(0, Math.floor(seconds));
  return `${Math.floor(left / 60)}:${String(left % 60).padStart(2, "0")}`;
}

/** The progress panel's line for each stage of a maker trade. */
export type RfqStage = keyof typeof RFQ_STAGE_TEXT;
export const RFQ_STAGE_TEXT = {
  fee: en("Checking the relay fee…"),
  proving: en("Proving your side of the trade…"),
  proved: en("Sending your side to the maker…"),
  accepted: en("Confirming with maker…"),
  "maker-leg": en("The maker signed its side. Submitting…"),
  submitting: en("Submitting the trade…"),
  settling: en("Settling privately…"),
  confirmed: en("Updating your private balance…"),
  settled: en("Settled."),
};

/** The start of every "maker didn't settle" error, so the panel can offer Swap. */
export const MAKER_DID_NOT_SETTLE = en(
  "The maker didn’t settle, so nothing was traded.",
);

/**
 * After a maker trade that did not settle. A leg that never got its proof can
 * run nowhere, so its reservation is dropped and the notes are free again. A
 * leg that was proved may still be paired by the maker until its deadline, so
 * its notes stay reserved until then.
 */
export function afterMakerFailure<
  Leg extends { requestId: string; leg?: unknown },
>({
  legs,
  requestId,
}: {
  legs: readonly Leg[];
  requestId?: string;
}): { drop?: Leg; reserved: boolean } {
  const record = requestId
    ? legs.find((leg) => same(leg.requestId, requestId))
    : undefined;
  return record?.leg
    ? { reserved: true }
    : { reserved: false, ...(record ? { drop: record } : {}) };
}
