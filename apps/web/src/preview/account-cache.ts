import { validDemoOrders } from "./limit-orders";
import { initialDemo, type DemoState, type DemoTokenSymbol } from "./demo";
import { DEMO_SYMBOLS } from "./markets";
import { contactAddressProblem } from "../contacts";

/** A sandbox saved before payments took SEAL addresses (v2) opens as a new one. */
export interface DemoAccountSnapshot {
  version: 3;
  revision: string;
  startedAt: number;
  account: DemoState;
}
export const demoAccountKey = (scope: string) =>
  `seal:demo-account:v3:${scope}`;
const SEND_KINDS = ["refundable", "direct", "link"];
const sealAddress = (value: unknown) =>
  typeof value === "string" &&
  value.length < 4000 &&
  // The sandbox runs on Ethereum (chain 1): the network only checks the id's form.
  contactAddressProblem(value, 1) === undefined;
export function newDemoAccount(
  symbols: DemoTokenSymbol[],
  empty = false,
  now = Date.now(),
): DemoAccountSnapshot {
  return {
    version: 3,
    revision: crypto.randomUUID(),
    startedAt: now,
    account: initialDemo(empty, now, symbols),
  };
}
export function parseDemoAccount(
  text: string | null,
  symbols: DemoTokenSymbol[],
): DemoAccountSnapshot | undefined {
  try {
    if (!text || text.length > 2_000_000) return;
    const saved = JSON.parse(text);
    const state = saved.account;
    if (
      saved.version !== 3 ||
      typeof saved.revision !== "string" ||
      saved.revision.length > 100 ||
      !Number.isSafeInteger(saved.startedAt) ||
      saved.startedAt <= 0 ||
      !state ||
      !Number.isSafeInteger(state.clockOffset) ||
      state.clockOffset < 0 ||
      !Array.isArray(state.transfers) ||
      state.transfers.length > 1000 ||
      !Array.isArray(state.activity) ||
      state.activity.length > 2000
    )
      return;
    const amount = (value: unknown) =>
      typeof value === "string" && /^(0|[1-9][0-9]{0,39})$/.test(value);
    for (const field of ["balances", "wallet", "pool"] as const) {
      if (
        !state[field] ||
        Object.keys(state[field]).length !== DEMO_SYMBOLS.length
      )
        return;
      for (const symbol of DEMO_SYMBOLS) {
        if (
          !amount(state[field][symbol]) ||
          (!symbols.includes(symbol) && state[field][symbol] !== "0")
        )
          return;
        state[field][symbol] = BigInt(state[field][symbol]);
      }
    }
    if (state.idleBalances !== undefined) {
      if (
        !state.idleBalances ||
        typeof state.idleBalances !== "object" ||
        Array.isArray(state.idleBalances)
      )
        return;
      for (const [symbol, value] of Object.entries(state.idleBalances)) {
        if (!symbols.includes(symbol as DemoTokenSymbol) || !amount(value))
          return;
        const idle = BigInt(value as string);
        if (idle > state.balances[symbol]) return;
        state.idleBalances[symbol] = idle;
      }
    }
    if (
      !state.notes ||
      typeof state.notes !== "object" ||
      Array.isArray(state.notes)
    )
      return;
    for (const [key, notes] of Object.entries(state.notes)) {
      const [symbol, mode, extra] = key.split(":");
      if (
        extra !== undefined ||
        !symbols.includes(symbol as DemoTokenSymbol) ||
        !["idle", "aave"].includes(mode) ||
        !Array.isArray(notes) ||
        !notes.every((note) => amount(note) && note !== "0")
      )
        return;
      state.notes[key] = notes.map((note: string) => BigInt(note));
    }
    // Sandboxes from releases that offered margin and looped yield: their positions and
    // trades are dropped, the rest of the demo is kept.
    delete state.margin;
    delete state.loops;
    if (Array.isArray(state.activity))
      state.activity = state.activity.filter(
        (entry: { kind?: unknown }) => entry?.kind !== "margin",
      );
    for (const entry of [...state.transfers, ...state.activity]) {
      if (
        !symbols.includes(entry.token) ||
        !amount(entry.amount) ||
        typeof entry.id !== "string" ||
        entry.id.length > 150
      )
        return;
      entry.amount = BigInt(entry.amount);
    }
    if (
      new Set(state.transfers.map((entry: { id: string }) => entry.id)).size !==
      state.transfers.length
    )
      return;
    for (const entry of state.transfers) {
      if (
        !["incoming", "outgoing"].includes(entry.direction) ||
        !SEND_KINDS.includes(entry.kind) ||
        !["pending", "claimed", "reclaimed", "final", "cancelled"].includes(
          entry.state,
        ) ||
        !Number.isSafeInteger(entry.availableAt) ||
        entry.availableAt < 0 ||
        (entry.kind === "link"
          ? entry.address !== undefined
          : !sealAddress(entry.address))
      )
        return;
    }
    if (
      !Array.isArray(state.contacts) ||
      state.contacts.length > 1000 ||
      !state.contacts.every(
        (contact: { name?: unknown; address?: unknown }) =>
          typeof contact?.name === "string" &&
          contact.name.trim().length > 0 &&
          contact.name.length <= 80 &&
          sealAddress(contact.address),
      )
    )
      return;
    for (const entry of state.activity) {
      if (
        !["deposit", "send", "withdraw", "receive", "reclaim", "swap"].includes(
          entry.kind,
        ) ||
        !Number.isSafeInteger(entry.time) ||
        (entry.method !== undefined && !SEND_KINDS.includes(entry.method)) ||
        (entry.address !== undefined && !sealAddress(entry.address))
      )
        return;
      if (entry.kind === "swap") {
        if (!symbols.includes(entry.to) || !amount(entry.received)) return;
        entry.received = BigInt(entry.received);
      }
    }
    if (
      state.orders !== undefined &&
      (!validDemoOrders(state.orders) ||
        state.orders.some(
          (o: { source: DemoTokenSymbol; destination: DemoTokenSymbol }) =>
            !symbols.includes(o.source) || !symbols.includes(o.destination),
        ))
    )
      return;
    return saved as DemoAccountSnapshot;
  } catch {
    return;
  }
}
export function readDemoAccount(scope: string, symbols: DemoTokenSymbol[]) {
  try {
    return parseDemoAccount(
      localStorage.getItem(demoAccountKey(scope)),
      symbols,
    );
  } catch {
    return;
  }
}
export function saveDemoAccount(scope: string, snapshot: DemoAccountSnapshot) {
  try {
    localStorage.setItem(
      demoAccountKey(scope),
      JSON.stringify(snapshot, (_, value) =>
        typeof value === "bigint" ? value.toString() : value,
      ),
    );
  } catch {
    /* Demo remains usable without persistent storage. */
  }
}
