/**
 * The relayer's market on the hash-based pool, over HTTP (wire contract:
 * `scripts/tests/fixtures/relayer-wire/hash-based/types.ts`): market swaps and limit orders through
 * the order hub and the route solver, private RFQ with the relayer's hosted maker, sponsored ERC-20
 * deposits, and exchange deposit addresses.
 *
 * The wallet proves; this client only carries the results:
 * - **Swap**: `swapQuote` → `PositionWallet.prepareIntent(swapIntent(quote))` →
 *   `placeIntent` → `postIntent` → `waitForIntent` until `filled` → `sync`. A market swap is an
 *   intent the solver fills at once; a limit order is one with `startAmount == endAmount`.
 * - **Cancel**: spend one of the intent's notes (`PositionWallet.cancelIntent`, relayable), then
 *   `refreshIntent` so the hub closes it.
 * - **RFQ**: `rfqReceive(sellPosition, sellShares, desks)` → `rfqQuote` from each desk with its
 *   own precommitment → `proveRfqLeg(rfqTakerLeg(quote, notes))` → `rfqAccept` → `waitForTrade`
 *   until `settled`. No precommitment is given out twice. The hosted maker proves its leg and its
 *   relayer settles the pair through `RfqAdapter.settle`.
 * - **Sponsored deposit**: `depositQuote` → `helpers.depositNote` → `signDeposit` (and
 *   optionally `signDepositPermit`) → `submitDeposit` → `waitForDeposit`.
 * - **Deposit address**: `deriveDepositAddress` → `registerDepositAddress` → pay the address →
 *   the relayer sweeps it into the owner's note.
 */
import { admittedFetch } from "../admission.js";
import type { DepositRequest } from "./deposit.js";
import type { DepositTerms } from "./depositAddress.js";
import { intentToWire, type Intent, type WireIntent } from "./intent.js";
import { retryingFetch } from "./relay.js";
import type { RfqLeg, RfqTerms } from "./rfq.js";
import type { IntentRequest, PositionRfqLegRequest } from "./wallet.js";

const withSlash = (url: string) => (url.endsWith("/") ? url : `${url}/`);

/** `POST /relay/intents/quote`: terms for an intent the solver can fill now. */
export interface SwapQuote {
  sellPosition: string;
  buyPosition: string;
  sellShares: bigint;
  /** Tokens the sold shares redeem for now. */
  sellAmount: bigint;
  /** What the route returns for them now. */
  buyAmount: bigint;
  /** The fill's network cost, in the bought token. */
  networkCost: bigint;
  /** `IntentAdapter.feeBps`: the fill fee on top of the owner's credit. */
  feeBps: number;
  startAmount: bigint;
  endAmount: bigint;
  auctionStart: bigint;
  auctionEnd: bigint;
  expiresAt: bigint;
  adapter: string;
  solver: string;
  block: number;
}

/** An intent as the hub reports it. */
export interface BookIntent {
  id: string;
  status: "open" | "filled" | "cancelled" | "expired";
  expiresAt: string;
  intent?: WireIntent;
  fill?: {
    transactionHash: string;
    credit: string;
    shares: string;
    commitment: string;
  };
}

/** `GET /relay/rfq/makers`. */
export interface RfqMaker {
  id: string;
  /** A pair can override the desk maximum when sell shares use another scale. */
  pairs: { sellPosition: string; buyPosition: string; maxShares?: string }[];
  minShares: string;
  maxShares: string;
  quoteSeconds: number;
  deadlineSeconds: number;
}

/** `POST /relay/rfq/quote`: what the maker pays for `sellShares`, and the trade it binds. */
export interface RfqQuote {
  quoteId: string;
  maker: string;
  adapter: string;
  chainId: string;
  sellPosition: string;
  buyPosition: string;
  sellShares: string;
  buyShares: string;
  makerPrecommitment: string;
  takerPrecommitment: string;
  nonce: string;
  deadline: string;
  validUntil: string;
  makerNote: string;
  takerNote: string;
  tradeHash: string;
  /** Gas and maker spread already deducted from the executable price, in buy shares. */
  costs?: { networkShares: string; spreadShares: string };
}

/** `GET /relay/rfq/trades/{tradeHash}`. */
export interface RfqTrade {
  tradeHash: string;
  state: "proving" | "settling" | "settled" | "refused" | "failed" | "expired";
  reason?: string;
  transactionHash?: string;
  makerLeg?: unknown;
  terms?: unknown;
}

/** `POST /relay/deposits/quote`. */
export interface DepositQuote {
  chainId: string;
  adapter: string;
  executor: string;
  position: string;
  amount: string;
  maxFee: string;
  deadline: string;
  nonce: string;
  signature?: string;
  [extra: string]: unknown;
}

/** The relayer quotes the whole opening, including its USDC charge.
 * Only a digest and gas estimate are needed before the user accepts. */
export interface MarginGasRequest {
  payer: string;
  openingHash: string;
  gas: number;
  size: number;
}
export interface MarginGasQuote extends MarginGasRequest {
  chainId: string;
  sponsor: string;
  executor: string;
  usdc: string;
  networkWei: string;
  networkUsdc: string;
  fee: string;
  expiresAt: number;
  signature: string;
}

/** A sponsored deposit or a deposit address as the relayer reports it. */
export interface MarketStatus {
  [field: string]: unknown;
  status?: string;
  state?: string;
  transactionHash?: string;
}

/** The wallet request for a swap quote: the quoted terms, sold from any notes that hold them. */
export function swapIntent(quote: SwapQuote): IntentRequest {
  return {
    sellPosition: quote.sellPosition,
    buyPosition: quote.buyPosition,
    sellShares: quote.sellShares,
    startAmount: quote.startAmount,
    endAmount: quote.endAmount,
    auctionStart: quote.auctionStart,
    auctionEnd: quote.auctionEnd,
    expiresAt: quote.expiresAt,
  };
}

/**
 * The taker's leg for an RFQ quote: it pays the maker and receives at its own precommitment, over
 * `notes`, the ones `rfqReceive` named for that precommitment.
 */
export function rfqTakerLeg(
  quote: RfqQuote,
  notes?: readonly string[],
): PositionRfqLegRequest {
  return {
    role: "taker",
    nonce: quote.nonce,
    deadline: Number(quote.deadline),
    pay: {
      position: quote.sellPosition,
      shares: BigInt(quote.sellShares),
      precommitment: quote.makerPrecommitment,
    },
    receive: {
      position: quote.buyPosition,
      shares: BigInt(quote.buyShares),
      precommitment: quote.takerPrecommitment,
    },
    ...(notes ? { notes } : {}),
  };
}

/** A leg as JSON: integers as decimal strings. */
export function rfqLegToWire(leg: RfqLeg) {
  return {
    proof: leg.proof,
    pv: leg.pv.map(String),
    relayer: leg.relayer,
    fee: leg.fee.toString(),
    memoHash: leg.memoHash,
    hint: leg.hint,
  };
}

/**
 * The relayer's market routes. Writes carry admission work and wait out a 429's `Retry-After`, as
 * `relayClient`'s do.
 */
export function marketClient(options: {
  url: string;
  fetch?: typeof fetch;
  retryAfterLimitSeconds?: number;
  signal?: AbortSignal;
}) {
  const request = retryingFetch(options.fetch ?? fetch, {
    limitSeconds: options.retryAfterLimitSeconds,
    signal: options.signal,
  });
  const at = (path: string) => new URL(path, withSlash(options.url)).toString();
  async function json<T>(response: Response): Promise<T> {
    const body = (await response.json().catch(() => ({}))) as T & {
      error?: string;
      reason?: string;
      message?: string;
    };
    if (!response.ok) {
      const error = new Error(
        // join gives "" for a body with neither: the status then names the failure.
        body.message ||
          [body.error, body.reason].filter(Boolean).join(": ") ||
          `Relayer: ${response.status}`,
      ) as Error & { status?: number; body?: unknown };
      error.status = response.status;
      error.body = body;
      throw error;
    }
    return body;
  }
  const get = async <T>(path: string) => json<T>(await request(at(path)));
  const post = async <T>(path: string, body: unknown) =>
    json<T>(
      await admittedFetch(request, at(path), {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify(body),
      }),
    );
  const poll = async <T>(
    read: () => Promise<T>,
    done: (value: T) => boolean,
    { seconds = 300, milliseconds = 1000 } = {},
  ) => {
    const end = Date.now() + seconds * 1000;
    for (;;) {
      const value = await read();
      if (done(value)) return value;
      if (Date.now() > end) return value;
      options.signal?.throwIfAborted();
      await new Promise((resolve) => setTimeout(resolve, milliseconds));
    }
  };
  const client = {
    // ------------------------------------------------------------- intents
    async swapQuote(request: {
      sellPosition: string;
      buyPosition: string;
      sellShares: bigint;
    }): Promise<SwapQuote> {
      const q = await post<Record<string, any>>("relay/intents/quote", {
        sellPosition: request.sellPosition,
        buyPosition: request.buyPosition,
        sellShares: request.sellShares.toString(),
      });
      return {
        sellPosition: q.sellPosition,
        buyPosition: q.buyPosition,
        sellShares: BigInt(q.sellShares),
        sellAmount: BigInt(q.sellAmount),
        buyAmount: BigInt(q.buyAmount),
        networkCost: BigInt(q.networkCost),
        feeBps: Number(q.feeBps),
        startAmount: BigInt(q.startAmount),
        endAmount: BigInt(q.endAmount),
        auctionStart: BigInt(q.auctionStart),
        auctionEnd: BigInt(q.auctionEnd),
        expiresAt: BigInt(q.expiresAt),
        adapter: q.adapter,
        solver: q.solver,
        block: Number(q.block),
      };
    },
    /** Publishes a proved intent on the hub, where solvers fill it. */
    postIntent: (intent: Intent) =>
      post<{ id: string; status: "open"; expiresAt: string }>(
        "relay/intents",
        intentToWire(intent),
      ),
    intent: (id: string) =>
      get<BookIntent>(`relay/intents/${encodeURIComponent(id)}`),
    /** Open intents, oldest first; pass `next` back as `after`. */
    book: (after?: string, limit?: number) =>
      get<{
        chainId: string;
        adapter: string;
        intents: {
          sequence: string;
          id: string;
          expiresAt: string;
          intent: WireIntent;
        }[];
        next: string;
      }>(
        `relay/intents?${new URLSearchParams({
          ...(after ? { after } : {}),
          ...(limit ? { limit: String(limit) } : {}),
        })}`,
      ),
    /** Asks the hub to look at the chain again: a spent note closes the intent. */
    refreshIntent: (id: string) =>
      post<{ id: string; status: BookIntent["status"] }>(
        "relay/intents/cancel",
        { id },
      ),
    /** Waits until the hub reports the intent closed (or `seconds` pass). */
    waitForIntent: (id: string, wait?: { seconds?: number }) =>
      poll(
        () => client.intent(id),
        (i) => i.status !== "open",
        wait,
      ),

    // ----------------------------------------------------------------- RFQ
    rfqMakers: () => get<{ makers: RfqMaker[] }>("relay/rfq/makers"),
    rfqQuote: async (request: {
      sellPosition: string;
      buyPosition: string;
      sellShares: bigint;
      takerPrecommitment: string;
    }) => {
      const quote = await post<Omit<RfqQuote, "takerPrecommitment">>(
        "relay/rfq/quote",
        {
          ...request,
          sellShares: request.sellShares.toString(),
        },
      );
      // The Rust service commits to the receive address in takerNote.
      return { ...quote, takerPrecommitment: request.takerPrecommitment };
    },
    rfqAccept: (quoteId: string, leg: RfqLeg) =>
      post<RfqTrade>("relay/rfq/accept", { quoteId, leg: rfqLegToWire(leg) }),
    rfqTrade: (tradeHash: string) =>
      get<RfqTrade>(`relay/rfq/trades/${encodeURIComponent(tradeHash)}`),
    waitForTrade: (tradeHash: string, wait?: { seconds?: number }) =>
      poll(
        () => client.rfqTrade(tradeHash),
        (t) => !["proving", "settling"].includes(t.state),
        wait,
      ),

    marginGasQuote: (request: MarginGasRequest) =>
      post<MarginGasQuote>("relay/margin/quote", request),
    submitMargin: (request: {
      quote: MarginGasQuote;
      opening: string;
      authorization: string;
    }) => post<{ transactionHash: string }>("relay/margin", request),

    // ---------------------------------------------------- sponsored deposits
    depositQuote: (request: {
      owner: string;
      position: string;
      amount: bigint;
    }) =>
      post<DepositQuote>("relay/deposits/quote", {
        ...request,
        amount: request.amount.toString(),
      }),
    submitDeposit: (deposit: {
      request: DepositRequest;
      signature: string;
      permitSignature?: string;
    }) =>
      post<MarketStatus & { id: string }>("relay/deposits", {
        ...deposit,
        permitSignature: deposit.permitSignature ?? "0x",
      }),
    deposit: (id: string) =>
      get<MarketStatus>(`relay/deposits/${encodeURIComponent(id)}`),

    // ---------------------------------------------------- deposit addresses
    registerDepositAddress: (terms: DepositTerms) =>
      post<MarketStatus & { address: string }>("relay/deposit-addresses", {
        terms: {
          ...terms,
          maxFee: terms.maxFee.toString(),
        },
      }),
    depositAddress: (address: string) =>
      get<MarketStatus>(`relay/deposit-addresses/${address}`),
  };
  return client;
}

export type MarketClient = ReturnType<typeof marketClient>;
export type { RfqTerms };
