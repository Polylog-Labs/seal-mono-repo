import type { DemoState } from "./demo";
import { DEMO_SYMBOLS, demoSwapFees, type DemoTokenSymbol } from "./markets";
import type { Config } from "../types";

export interface DemoLimitOrder {
  id: string;
  source: DemoTokenSymbol;
  destination: DemoTokenSymbol;
  amount: string;
  minimum: string;
  debit: string;
  createdAt: number;
  expiresAt: number;
  status: "open" | "filled" | "cancelled";
  /** Sells the yield-bearing balance; otherwise the plain one. */
  sourceEarning?: boolean;
  /** Fills into the plain version when false; earning yield is the default. */
  destinationEarning?: boolean;
}
const plainOf = (state: DemoState, symbol: DemoTokenSymbol) =>
  state.idleBalances?.[symbol] ?? 0n;
/** The balance an order spends: plain or yield-bearing, when it says which. */
function spendable(
  state: DemoState,
  order: Pick<DemoLimitOrder, "source" | "sourceEarning">,
) {
  const plain = plainOf(state, order.source);
  return order.sourceEarning === undefined
    ? state.balances[order.source]
    : order.sourceEarning
      ? state.balances[order.source] - plain
      : plain;
}
export function demoOrderStatus(order: DemoLimitOrder, now = Date.now()) {
  return order.status === "open" && order.expiresAt <= now
    ? "expired"
    : order.status;
}
export function placeDemoOrder(
  state: DemoState,
  terms: Omit<DemoLimitOrder, "debit" | "status" | "createdAt">,
  config: Config,
  now = Date.now(),
): DemoState {
  if (
    !config.preview ||
    ![terms.source, terms.destination].every((s) =>
      config.tokens.some((t) => t.symbol === s),
    ) ||
    terms.source === terms.destination
  )
    throw new Error("Choose two supported assets.");
  if (
    !terms.id ||
    terms.id.length > 150 ||
    ![terms.amount, terms.minimum].every((value) =>
      /^[1-9][0-9]{0,39}$/.test(value),
    )
  )
    throw new Error("Enter valid positive order amounts.");
  const amount = BigInt(terms.amount),
    minimum = BigInt(terms.minimum);
  if (
    amount <= 0n ||
    minimum <= 0n ||
    !Number.isSafeInteger(terms.expiresAt) ||
    terms.expiresAt <= now
  )
    throw new Error(
      "Enter a positive amount, minimum receive and future expiry.",
    );
  const { debit } = demoSwapFees(
    terms.source,
    terms.destination,
    amount,
    config,
  );
  if (debit > spendable(state, terms))
    throw new Error("Your balance must cover the order and trading fee.");
  if (state.orders?.some((o) => o.id === terms.id))
    throw new Error("This order is already saved.");
  if ((state.orders?.length ?? 0) >= 1000)
    throw new Error("Reset the sandbox before creating more orders.");
  return {
    ...state,
    orders: [
      { ...terms, debit: debit.toString(), status: "open", createdAt: now },
      ...(state.orders ?? []),
    ],
  };
}
export function settleDemoOrder(
  state: DemoState,
  id: string,
  action: "fill" | "cancel",
  now = Date.now(),
): DemoState {
  const order = state.orders?.find((o) => o.id === id);
  if (!order || demoOrderStatus(order, now) !== "open")
    throw new Error("This order is no longer open.");
  const debit = BigInt(order.debit),
    received = BigInt(order.minimum);
  if (action === "fill" && debit > spendable(state, order))
    throw new Error(
      "Insufficient balance. Cancel this order or add funds before filling it.",
    );
  const orders = state.orders!.map((o) =>
    o.id === id
      ? {
          ...o,
          status:
            action === "fill" ? ("filled" as const) : ("cancelled" as const),
        }
      : o,
  );
  if (action === "cancel") return { ...state, orders };
  const idle = { ...state.idleBalances };
  const plain = idle[order.source] ?? 0n;
  idle[order.source] =
    order.sourceEarning === true
      ? plain
      : plain - (debit < plain ? debit : plain);
  if (order.destinationEarning === false)
    idle[order.destination] = (idle[order.destination] ?? 0n) + received;
  return {
    ...state,
    orders,
    idleBalances: idle,
    balances: {
      ...state.balances,
      [order.source]: state.balances[order.source] - debit,
      [order.destination]: state.balances[order.destination] + received,
    },
    pool: {
      ...state.pool,
      [order.source]: state.pool[order.source] - debit,
      [order.destination]: state.pool[order.destination] + received,
    },
    activity: [
      {
        id: `order-${id}`,
        kind: "swap",
        token: order.source,
        to: order.destination,
        amount: debit,
        received,
        time: now + state.clockOffset,
      },
      ...state.activity,
    ],
  };
}
export function validDemoOrders(value: unknown): value is DemoLimitOrder[] {
  if (!Array.isArray(value) || value.length > 1000) return false;
  const positive = (v: unknown) =>
    typeof v === "string" && /^[1-9][0-9]{0,39}$/.test(v);
  return (
    new Set(value.map((o) => o?.id)).size === value.length &&
    value.every(
      (o) =>
        o &&
        typeof o.id === "string" &&
        o.id.length > 0 &&
        o.id.length <= 150 &&
        DEMO_SYMBOLS.includes(o.source) &&
        DEMO_SYMBOLS.includes(o.destination) &&
        o.source !== o.destination &&
        positive(o.amount) &&
        positive(o.minimum) &&
        positive(o.debit) &&
        BigInt(o.debit) >= BigInt(o.amount) &&
        Number.isSafeInteger(o.createdAt) &&
        o.createdAt > 0 &&
        Number.isSafeInteger(o.expiresAt) &&
        o.expiresAt > o.createdAt &&
        ["open", "filled", "cancelled"].includes(o.status) &&
        [o.sourceEarning, o.destinationEarning].every(
          (flag) => flag === undefined || typeof flag === "boolean",
        ),
    )
  );
}
