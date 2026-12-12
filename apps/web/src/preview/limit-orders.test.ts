import { describe, it, expect } from "vitest";
import { initialDemo } from "./demo";
import {
  placeDemoOrder,
  settleDemoOrder,
  demoOrderStatus,
  validDemoOrders,
} from "./limit-orders";
import { newDemoAccount, parseDemoAccount } from "./account-cache";
import { validateConfig } from "../config";
import sandbox from "../../public/preview-config.json";

const config = validateConfig(sandbox);
const now = 1_800_000_000_000;
const terms = {
  id: "limit-1",
  source: "USDC" as const,
  destination: "USDT" as const,
  amount: "100000000",
  minimum: "102000000",
  expiresAt: now + 60_000,
};
const account = () => initialDemo(false, now, ["USDC", "USDT"]);
const placed = () => placeDemoOrder(account(), terms, config, now);

describe("sandbox limit orders", () => {
  it("keeps funds available until full settlement and records a single filled swap", () => {
    const before = account(),
      open = placed();
    expect(open.balances).toEqual(before.balances);
    expect(open.activity).toEqual(before.activity);
    const filled = settleDemoOrder(open, terms.id, "fill", now + 1);
    expect(filled.balances.USDC).toBe(
      before.balances.USDC - BigInt(open.orders![0].debit),
    );
    expect(filled.balances.USDT).toBe(before.balances.USDT + 102000000n);
    expect(filled.activity[0]).toMatchObject({
      kind: "swap",
      received: 102000000n,
      to: "USDT",
    });
    expect(filled.orders![0].status).toBe("filled");
    expect(() => settleDemoOrder(filled, terms.id, "fill", now + 2)).toThrow(
      /no longer open/,
    );
    expect(open.orders![0].status).toBe("open");
  });
  it("cancels without moving funds and prevents later fills", () => {
    const open = placed(),
      cancelled = settleDemoOrder(open, terms.id, "cancel", now + 1);
    expect(cancelled.balances).toEqual(open.balances);
    expect(cancelled.activity).toEqual(open.activity);
    expect(() => settleDemoOrder(cancelled, terms.id, "fill", now + 2)).toThrow(
      /no longer open/,
    );
  });
  it("expires at the deadline and refuses an order that expires during proof generation", () => {
    const open = placed();
    expect(demoOrderStatus(open.orders![0], terms.expiresAt)).toBe("expired");
    expect(() =>
      settleDemoOrder(open, terms.id, "fill", terms.expiresAt),
    ).toThrow(/no longer open/);
    expect(() =>
      placeDemoOrder(account(), terms, config, terms.expiresAt),
    ).toThrow(/future expiry/);
  });
  it("rechecks available funds after other actions spend the source balance", () => {
    const open = placed();
    const spent = { ...open, balances: { ...open.balances, USDC: 0n } };
    expect(() => settleDemoOrder(spent, terms.id, "fill", now + 1)).toThrow(
      /Insufficient balance/,
    );
    expect(
      settleDemoOrder(spent, terms.id, "cancel", now + 1).orders![0].status,
    ).toBe("cancelled");
  });
  it("rejects invalid terms, duplicates and real deployment configuration", () => {
    for (const update of [
      { minimum: "0" },
      { amount: "-1" },
      { destination: "USDC" as const },
      { expiresAt: NaN },
    ])
      expect(() =>
        placeDemoOrder(account(), { ...terms, ...update }, config, now),
      ).toThrow();
    expect(() => placeDemoOrder(placed(), terms, config, now)).toThrow(
      /already saved/,
    );
    expect(() =>
      placeDemoOrder(account(), terms, { ...config, preview: false }, now),
    ).toThrow();
  });
  it("persists orders and rejects malformed saved terms", () => {
    const snapshot = {
      ...newDemoAccount(["USDC", "USDT"], false, now),
      account: placed(),
    };
    const encode = (v: unknown) =>
      JSON.stringify(v, (_, value) =>
        typeof value === "bigint" ? String(value) : value,
      );
    expect(
      parseDemoAccount(encode(snapshot), ["USDC", "USDT"])?.account.orders,
    ).toEqual(snapshot.account.orders);
    expect(
      validDemoOrders([{ ...snapshot.account.orders![0], debit: "1" }]),
    ).toBe(false);
    expect(
      parseDemoAccount(
        encode({
          ...snapshot,
          account: { ...snapshot.account, orders: [null] },
        }),
        ["USDC", "USDT"],
      ),
    ).toBeUndefined();
  });
});

describe("plain and yield-bearing limit orders", () => {
  it("fills into the earning version unless the order asks for plain", () => {
    const earning = settleDemoOrder(
      placeDemoOrder(account(), terms, config, now),
      terms.id,
      "fill",
      now,
    );
    expect(earning.idleBalances?.[terms.destination] ?? 0n).toBe(0n);
    const plain = settleDemoOrder(
      placeDemoOrder(
        account(),
        { ...terms, destinationEarning: false },
        config,
        now,
      ),
      terms.id,
      "fill",
      now,
    );
    expect(plain.idleBalances?.[terms.destination]).toBe(BigInt(terms.minimum));
  });

  it("rejects an order its named balance cannot cover", () => {
    expect(() =>
      placeDemoOrder(
        account(),
        { ...terms, sourceEarning: false },
        config,
        now,
      ),
    ).toThrow("balance must cover");
  });
});
