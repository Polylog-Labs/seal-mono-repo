import type { DemoNotes } from "./demo-notes";
import { en } from "../../../shared/i18n/core";
import { swapMinimumReceived } from "../quote";
import type { SandboxSwapQuote } from "./swap-quote-types";
import type { Config } from "../types";
import { parseAmount } from "../math";
import { maxPoolSwapAmount } from "../swap-amount";
import { shareBase, sandboxPathForChain } from "../network";
import { ASSETS } from "../assets";
import { sandboxAddress, sandboxContacts } from "./demo-addresses";
import { LINK_DEFAULT_MINUTES, linkExpiryError } from "../payment-links";
import {
  DEMO_SYMBOLS,
  DEMO_USD_PRICES,
  demoAmountLimit,
  demoUnit,
  demoSwapFees,
  type DemoTokenSymbol,
} from "./markets";
export type { DemoTokenSymbol } from "./markets";
type TokenSymbol = DemoTokenSymbol;
export type DemoKind =
  | "deposit"
  | "send"
  | "withdraw"
  | "receive"
  | "reclaim"
  | "margin-open"
  | "margin-fund"
  | "margin-reduce"
  | "margin-close"
  | "swap";
/**
 * How a sandbox payment goes out, as on the live app's send card: reclaimable (the recipient
 * claims it, the sender can take it back after 7 days), direct (final on arrival) or a link.
 */
export type DemoSendKind = "refundable" | "direct" | "link";
type MarginEvent =
  | "margin-open"
  | "margin-close"
  | "margin-fund"
  | "margin-reduce";
export type DemoActivity = (
  | { kind: MarginEvent; token: string; decimals: number }
  | {
      kind: Exclude<DemoKind, MarginEvent>;
      token: TokenSymbol;
      decimals?: never;
    }
) & {
  id: string;
  amount: bigint;
  received?: bigint;
  to?: TokenSymbol;
  /** A send's or payment's other side: a SEAL address, or nothing for a link. */
  address?: string;
  method?: DemoSendKind;
  time: number;
};
export interface DemoTransfer {
  id: string;
  token: TokenSymbol;
  amount: bigint;
  direction: "incoming" | "outgoing";
  kind: DemoSendKind;
  /** `final`: a direct payment, which nobody claims. `cancelled`: a link taken back. */
  state: "pending" | "claimed" | "reclaimed" | "final" | "cancelled";
  /** The end of the recipient-only window, or when a link stops working. */
  availableAt: number;
  /** The other side's SEAL address; none for a link. */
  address?: string;
}
/** A name the sandbox account gave a SEAL address. */
export interface DemoContact {
  address: string;
  name: string;
}
export interface DemoState {
  orders?: import("./limit-orders").DemoLimitOrder[];
  leveragedPositions?: import("./margin").DemoMargin[];
  /** Demo wallet assets outside the SEAL listing, keyed by reserve address. */
  marginWallet?: Record<string, bigint>;
  balances: Record<TokenSymbol, bigint>;
  idleBalances?: Partial<Record<TokenSymbol, bigint>>;
  wallet: Record<TokenSymbol, bigint>;
  pool: Record<TokenSymbol, bigint>;
  transfers: DemoTransfer[];
  activity: DemoActivity[];
  /** Each position's notes (demo-notes.ts): they always add up to its balance. */
  notes: DemoNotes;
  contacts: DemoContact[];
  clockOffset: number;
}
const dollar = 1000000n;
// The opening holdings' value spells pi to the displayed six decimals.
const startingUsdUnits = 31_415_926_535n;
/** 3.14 ETH. */
const startingEth = (314n * demoUnit("ETH")) / 100n;
const startingEthUsdUnits =
  (startingEth * DEMO_USD_PRICES.ETH * dollar) / demoUnit("ETH");
/** A payment someone sent the demo account, already in its USDC: its history shows both ways in. */
const examplePayment = 500n * dollar;
/** The first of two USDC deposits: with the payment, three notes, enough to show combining. */
const firstUsdcDeposit = 20_000n * dollar;
export const DEMO_DELAY = 7 * 24 * 60 * 60 * 1000;
/** How long a sandbox payment link works when the sender picks nothing: as on the live app. */
const DEMO_LINK_DEFAULT = LINK_DEFAULT_MINUTES * 60_000;
export function initialDemo(
  empty = false,
  now = Date.now(),
  symbols: readonly TokenSymbol[] = ["USDC", "USDT"],
): DemoState {
  const startingUsdc =
    startingUsdUnits -
    (symbols.includes("USDT") ? 2500n * dollar : 0n) -
    (symbols.includes("ETH") ? startingEthUsdUnits : 0n);
  const secondUsdcDeposit = startingUsdc - firstUsdcDeposit - examplePayment;
  const state: DemoState = {
    balances: {
      USDC: empty ? 0n : startingUsdc,
      USDT: empty ? 0n : 2500n * dollar,
      ETH: empty ? 0n : startingEth,
      WETH: 0n,
      WBTC: 0n,
      wstETH: 0n,
      DAI: 0n,
      EURC: 0n,
      PYUSD: 0n,
      XAUT: 0n,
    },
    wallet: {
      USDC: 25000n * dollar,
      USDT: 25000n * dollar,
      ETH: 10n * demoUnit("ETH"),
      WETH: 10n * demoUnit("WETH"),
      WBTC: demoUnit("WBTC"),
      wstETH: 5n * demoUnit("wstETH"),
      DAI: 25000n * demoUnit("DAI"),
      EURC: 25000n * demoUnit("EURC"),
      PYUSD: 25000n * demoUnit("PYUSD"),
      XAUT: 10n * demoUnit("XAUT"),
    },
    pool: {
      USDC: 3200000n * dollar,
      USDT: 800000n * dollar,
      ETH: 1000n * demoUnit("ETH"),
      WETH: 1000n * demoUnit("WETH"),
      WBTC: 100n * demoUnit("WBTC"),
      wstETH: 100n * demoUnit("wstETH"),
      DAI: 800000n * demoUnit("DAI"),
      EURC: 800000n * demoUnit("EURC"),
      PYUSD: 800000n * demoUnit("PYUSD"),
      XAUT: 1000n * demoUnit("XAUT"),
    },
    clockOffset: 0,
    contacts: sandboxContacts(),
    transfers: empty
      ? []
      : [
          {
            id: "welcome",
            token: "USDC",
            amount: 125n * dollar,
            direction: "incoming",
            kind: "refundable",
            state: "pending",
            availableAt: now + DEMO_DELAY,
            address: sandboxAddress("Sam"),
          },
          {
            id: "sent",
            token: "USDT",
            amount: 250n * dollar,
            direction: "outgoing",
            kind: "refundable",
            state: "pending",
            availableAt: now + DEMO_DELAY,
            address: sandboxAddress("Alex"),
          },
        ],
    activity: empty
      ? []
      : (
          [
            {
              id: "example-deposit-usdt",
              kind: "deposit",
              token: "USDT",
              amount: 2750n * dollar,
              time: now - 86400000,
            },
            {
              id: "example-deposit-eth",
              kind: "deposit",
              token: "ETH",
              amount: startingEth,
              time: now - 30 * 3600000,
            },
            {
              id: "example-send",
              kind: "send",
              token: "USDT",
              amount: 250n * dollar,
              address: sandboxAddress("Alex"),
              method: "refundable",
              time: now - 3600000,
            },
            {
              id: "example-payment",
              kind: "receive",
              token: "USDC",
              amount: examplePayment,
              address: sandboxAddress("Sam"),
              method: "direct",
              time: now - 5 * 3600000,
            },
            {
              id: "example-deposit-usdc",
              kind: "deposit",
              token: "USDC",
              amount: secondUsdcDeposit,
              time: now - 172800000,
            },
            {
              id: "example-first-deposit-usdc",
              kind: "deposit",
              token: "USDC",
              amount: firstUsdcDeposit,
              time: now - 259200000,
            },
          ] satisfies DemoActivity[]
        ).sort((a, b) => b.time - a.time),
    // The notes that history left: one per deposit and payment, and the USDT send's change.
    notes: empty
      ? {}
      : {
          "USDC:aave": [firstUsdcDeposit, secondUsdcDeposit, examplePayment],
          "USDT:aave": [2500n * dollar],
          "ETH:aave": [startingEth],
        },
  };
  for (const symbol of DEMO_SYMBOLS) {
    if (symbols.includes(symbol)) continue;
    state.balances[symbol] = 0n;
    state.wallet[symbol] = 0n;
    state.pool[symbol] = 0n;
  }
  state.transfers = state.transfers.filter((transfer) =>
    symbols.includes(transfer.token),
  );
  state.activity = state.activity.filter(
    (entry) => entry.decimals === undefined && symbols.includes(entry.token),
  );
  state.notes = Object.fromEntries(
    Object.entries(state.notes).filter(([key]) =>
      symbols.includes(key.split(":")[0] as TokenSymbol),
    ),
  );
  return state;
}
export function demoAmount(
  text: string,
  symbol: TokenSymbol = "USDC",
  balance?: bigint,
) {
  const amount = parseAmount(text, ASSETS[symbol].decimals);
  if (balance !== undefined && amount > balance)
    throw new Error("Amount exceeds the available balance.");
  if (amount > demoAmountLimit(symbol))
    throw new Error(`Try an amount up to 1,000,000 ${symbol} in the demo.`);
  return amount;
}

/** Keep a valid quote size even when the exact debit would exceed the balance. */
export function demoSwapInput(
  text: string,
  source: TokenSymbol,
  destination: TokenSymbol,
  balance: bigint,
  config: Config,
) {
  let amount: bigint | undefined;
  let error: string | undefined;
  try {
    amount = demoAmount(text, source);
  } catch (cause) {
    // Leave a blank, zero or unfinished decimal quiet while the user types.
    if (
      cause instanceof Error &&
      !/^0*(\.0*)?$/.test(text) &&
      !text.endsWith(".")
    )
      error = cause.message;
  }
  const fees = demoSwapFees(source, destination, amount ?? 0n, config);
  if (amount !== undefined && amount > balance)
    error = en("Amount exceeds the available balance.");
  else if (fees.debit > balance)
    error = en("Your demo balance must cover the amount and swap fee.");
  const spendable = maxPoolSwapAmount(balance, fees.bps);
  const cap = demoAmountLimit(source);
  return { amount, fees, error, maximum: spendable < cap ? spendable : cap };
}
export type DemoOperation =
  | {
      kind: "deposit" | "withdraw";
      token: TokenSymbol;
      amount: bigint;
      /** A deposit the intent service sends: its fee comes out of the amount. */
      fee?: bigint;
    }
  | {
      kind: "send";
      token: TokenSymbol;
      amount: bigint;
      method: DemoSendKind;
      /** The recipient's SEAL address; none for a link. */
      address?: string;
      /** How long a link works, in milliseconds. */
      linkFor?: number;
    }
  | {
      kind: "swap";
      token: TokenSymbol;
      to: TokenSymbol;
      amount: bigint;
      quote: SandboxSwapQuote;
      /** Sell the yield-bearing balance (true) or the plain one (false).
       * Omitted: spend plain funds first, as every sandbox spend does. */
      fromEarning?: boolean;
      /** Receive the plain version (false). Earning yield is the default. */
      toEarning?: boolean;
    }
  | { kind: "receive" | "reclaim" | "cancel"; transferId: string };
export function applyDemoOperation(
  state: DemoState,
  operation: DemoOperation,
  id: string,
  now = Date.now(),
  config?: Config,
): DemoState {
  const next = {
    ...state,
    balances: { ...state.balances },
    wallet: { ...state.wallet },
    pool: { ...state.pool },
    transfers: state.transfers.map((transfer) => ({ ...transfer })),
    activity: [...state.activity],
  };
  let amount: bigint, token: TokenSymbol;
  if ("transferId" in operation) {
    const transfer = next.transfers.find(
      (item) => item.id === operation.transferId,
    );
    if (!transfer || transfer.state !== "pending")
      throw new Error("This demo transfer has already been settled.");
    if (operation.kind === "receive" && transfer.direction !== "incoming")
      throw new Error("This transfer belongs to the recipient.");
    if (
      operation.kind === "reclaim" &&
      (transfer.direction !== "outgoing" ||
        transfer.kind !== "refundable" ||
        now + state.clockOffset < transfer.availableAt)
    )
      throw new Error("This transfer becomes reclaimable after 7 days.");
    if (
      operation.kind === "cancel" &&
      (transfer.direction !== "outgoing" || transfer.kind !== "link")
    )
      throw new Error("Only a payment link you sent can be cancelled.");
    transfer.state =
      operation.kind === "receive"
        ? "claimed"
        : operation.kind === "cancel"
          ? "cancelled"
          : "reclaimed";
    ({ amount, token } = transfer);
    next.balances[token] += amount;
    next.activity.unshift({
      id,
      kind: operation.kind === "receive" ? "receive" : "reclaim",
      token,
      amount,
      ...(transfer.address ? { address: transfer.address } : {}),
      method: transfer.kind,
      time: now + state.clockOffset,
    });
    return next;
  } else {
    ({ amount, token } = operation);
    if (
      !DEMO_SYMBOLS.includes(token) ||
      amount <= 0n ||
      amount > demoAmountLimit(token)
    )
      throw new Error("Enter a valid demo amount.");
    if (operation.kind === "swap") {
      const { to } = operation;
      if (!DEMO_SYMBOLS.includes(to) || to === token)
        throw new Error("Choose a different supported asset.");
      const { fee, debit } = demoSwapFees(token, to, amount, config);
      const quote = operation.quote;
      if (
        !config?.preview ||
        !quote ||
        quote.chainId !== BigInt(config.chainId) ||
        quote.amountIn !== amount ||
        quote.tokenIn.toLowerCase() !==
          config.tokens
            .find((t) => t.symbol === token)
            ?.address.toLowerCase() ||
        quote.tokenOut.toLowerCase() !==
          config.tokens.find((t) => t.symbol === to)?.address.toLowerCase() ||
        quote.minAssetsOut !==
          swapMinimumReceived(quote.assetsOut, quote.slippageBps)
      )
        throw new Error("Refresh the quote for this swap.");
      if (Number(quote.expiresAt) <= now / 1000)
        throw new Error(
          "The swap quote expired. Refresh it before continuing.",
        );
      const received = quote.assetsOut;
      if (debit > next.balances[token])
        throw new Error("Include the swap fee in your available demo balance.");
      if (received <= 0n) throw new Error("Insufficient quoted liquidity.");
      const idle = { ...state.idleBalances };
      const plain = idle[token] ?? 0n;
      if (operation.fromEarning === undefined)
        idle[token] = plain - (debit < plain ? debit : plain);
      else if (operation.fromEarning) {
        if (debit > next.balances[token] - plain)
          throw new Error(
            "Your earning balance must cover the amount and swap fee.",
          );
      } else {
        if (debit > plain)
          throw new Error(
            "Your plain balance must cover the amount and swap fee.",
          );
        idle[token] = plain - debit;
      }
      if (operation.toEarning === false) idle[to] = (idle[to] ?? 0n) + received;
      next.idleBalances = idle;
      next.balances[token] -= debit;
      next.balances[to] += received;
      next.pool[token] -= debit;
      next.pool[to] += received;
      // Like the live adapter, the fee leaves pool backing for the guardian.
      next.activity.unshift({
        id,
        kind: "swap",
        token,
        amount: amount + fee,
        received,
        to,
        time: now + state.clockOffset,
      });
      return next;
    }
    if (operation.kind === "deposit") {
      if (amount > next.wallet[token])
        throw new Error("This is more than your example wallet balance.");
      const fee = operation.fee ?? 0n;
      if (fee < 0n || fee * 10n > amount)
        throw new Error(
          "The intent service fee is more than 10% of this deposit. Deposit more, or pay gas from your wallet.",
        );
      next.wallet[token] -= amount;
      next.balances[token] += amount - fee;
      next.pool[token] += amount - fee;
      next.activity.unshift({
        id,
        kind: "deposit",
        token,
        amount: amount - fee,
        time: now + state.clockOffset,
      });
      return next;
    }
    if (amount > next.balances[token])
      throw new Error("This is more than your available demo balance.");
    next.balances[token] -= amount;
    if (operation.kind === "withdraw") {
      next.wallet[token] += amount;
      next.pool[token] -= amount;
    } else if (operation.kind === "send") {
      const { method, address } = operation;
      if (method !== "link" && !address)
        throw new Error("Enter the recipient’s SEAL address.");
      const linkFor = operation.linkFor ?? DEMO_LINK_DEFAULT;
      const linkProblem =
        method === "link" ? linkExpiryError(linkFor / 60_000) : undefined;
      if (linkProblem) throw new Error(linkProblem);
      next.transfers.unshift({
        id,
        token,
        amount,
        direction: "outgoing",
        kind: method,
        state: method === "direct" ? "final" : "pending",
        availableAt:
          now + state.clockOffset + (method === "link" ? linkFor : DEMO_DELAY),
        ...(method === "link" ? {} : { address }),
      });
      next.activity.unshift({
        id,
        kind: "send",
        token,
        amount,
        ...(method === "link" ? {} : { address }),
        method,
        time: now + state.clockOffset,
      });
      return next;
    }
  }
  next.activity.unshift({
    id,
    kind: operation.kind,
    token,
    amount,
    time: now + state.clockOffset,
  });
  return next;
}
export interface DemoRequest {
  format: "seal-demo-request";
  version: 1;
  token: TokenSymbol;
  amount: string;
  recipient: "Alex (demo)";
}
export function demoRequestLink(token: TokenSymbol, amount: string) {
  demoAmount(amount, token);
  const request: DemoRequest = {
    format: "seal-demo-request",
    version: 1,
    token,
    amount,
    recipient: "Alex (demo)",
  };
  const destination = shareBase(location.href);
  const path =
    destination.origin === location.origin
      ? location.pathname + location.search
      : sandboxPathForChain(1);
  return `${destination.origin}${path}#demo-request=${encodeURIComponent(JSON.stringify(request))}`;
}
export function readDemoRequest(hash: string): DemoRequest | null {
  if (!hash.startsWith("#demo-request=")) return null;
  if (hash.length > 1500)
    throw new Error("This demo payment link is too long.");
  const data = JSON.parse(decodeURIComponent(hash.slice(14))) as DemoRequest;
  if (
    !data ||
    data.format !== "seal-demo-request" ||
    data.version !== 1 ||
    !DEMO_SYMBOLS.includes(data.token) ||
    data.recipient !== "Alex (demo)" ||
    typeof data.amount !== "string"
  )
    throw new Error("Invalid demo payment link.");
  demoAmount(data.amount, data.token);
  return data;
}
export function encodeDemoTransfer(transfer: DemoTransfer) {
  return JSON.stringify(
    {
      format: "seal-demo-transfer",
      version: 1,
      id: transfer.id,
      token: transfer.token,
      amount: transfer.amount.toString(),
    },
    null,
    2,
  );
}
/** A sandbox payment link: it opens the transfer in the sandbox's Receive. */
export function demoLinkUrl(transfer: DemoTransfer) {
  return `${shareBase(location.href).origin}${sandboxPathForChain(1)}#demo-transfer=${encodeURIComponent(encodeDemoTransfer(transfer).replace(/\s+/g, ""))}`;
}
/** The transfer a sandbox link carries, as text for `readDemoTransfer`. */
export function readDemoLink(hash: string) {
  if (!hash.startsWith("#demo-transfer=")) return undefined;
  if (hash.length > 1500) throw new Error("This demo link is too long.");
  return decodeURIComponent(hash.slice("#demo-transfer=".length));
}
export function readDemoTransfer(text: string, state: DemoState): DemoTransfer {
  if (text.length > 10000)
    throw new Error("Choose a demo transfer smaller than 10 KB.");
  let data;
  try {
    data = JSON.parse(text);
  } catch {
    throw new Error("Paste or upload a valid demo transfer.");
  }
  if (!data || data.format !== "seal-demo-transfer" || data.version !== 1)
    throw new Error(
      "This preview accepts demo transfers only. Keep real private transfers in your wallet account.",
    );
  const transfer = state.transfers.find(
    (transfer) =>
      transfer.id === data.id &&
      transfer.token === data.token &&
      transfer.amount.toString() === data.amount,
  );
  if (transfer?.kind === "link" && transfer.direction === "outgoing")
    throw new Error(
      "This is your own demo payment link. Whoever opens it in a real account claims it; cancel it in Transfers to take it back.",
    );
  if (!transfer || transfer.direction !== "incoming")
    throw new Error("This demo transfer is not addressed to you.");
  if (transfer.state !== "pending")
    throw new Error("This demo transfer has already been claimed.");
  return transfer;
}
