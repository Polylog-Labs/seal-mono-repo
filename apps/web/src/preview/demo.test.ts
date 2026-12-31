import { swapMinimumReceived } from "../quote";
import type { SandboxSwapQuote } from "./swap-quote-types";
import preview from "../../public/preview-config.json";
import type { Config } from "../types";
import { describe, expect, it } from "vitest";
import {
  applyDemoOperation,
  DEMO_DELAY,
  demoAmount,
  demoSwapInput,
  encodeDemoTransfer,
  initialDemo,
  readDemoTransfer,
  readDemoRequest,
} from "./demo";
import {
  DEMO_SYMBOLS,
  DEMO_USD_PRICES,
  demoUnit,
  type DemoTokenSymbol,
} from "./markets";
import { sandboxAddress } from "./demo-addresses";
import { isSandboxAddress, sandboxAddressProblem } from "../sandbox-addresses";
import { contactAddressProblem } from "../contacts";
const unit = 1000000n;
const alex = sandboxAddress("Alex");

describe("sandbox swap amounts", () => {
  const balance = 23_829_126_535n;
  const input = (text: string, available = balance, stableSwapBps = 0) =>
    demoSwapInput(text, "USDC", "USDT", available, {
      ...preview,
      protocolFees: { ...preview.protocolFees, stableSwapBps },
    } as Config);

  it("compares exact units and includes the fee in the debit", () => {
    expect(input("23829.126535")).toMatchObject({
      amount: balance,
      maximum: balance,
      error: undefined,
    });
    for (const amount of ["23829.126536", "50000"])
      expect(input(amount).error).toMatch(/exceeds the available balance/);
    expect(input("50000").amount).toBe(50_000n * unit);
    expect(input("10000000000000000000000").amount).toBeUndefined();
    expect(input("0.000001", 0n).error).toMatch(/balance/);
    const max = input("100", 100_250_000n, 25);
    expect(max.maximum).toBe(100n * unit);
    expect(max.fees.debit).toBe(100_250_000n);
    expect(max.error).toBeUndefined();
    expect(input("100.000001", 100_250_000n, 25).error).toMatch(/swap fee/);
  });

  it("caps MAX and typed amounts even if the account holds more than the demo limit", () => {
    const available = 2_000_000n * unit;
    expect(input("1000000", available)).toMatchObject({
      maximum: 1_000_000n * unit,
      error: undefined,
    });
    expect(input("1000000.000001", available).error).toMatch(/1,000,000 USDC/);
    for (const partial of ["", "0", "0.0", "1."])
      expect(input(partial)).toMatchObject({
        amount: undefined,
        error: undefined,
      });
  });
});

function marketQuote(amountIn: bigint): SandboxSwapQuote {
  const assetsOut = (amountIn * 10n ** 18n) / (3500n * unit);
  return {
    source: "market",
    chainId: 1n,
    amountIn,
    assetsOut,
    tokenIn: preview.tokens.find((t) => t.symbol === "USDC")!.address,
    tokenOut: preview.tokens.find((t) => t.symbol === "WETH")!.address,
    uniswapPool: preview.marketSwap.pools[1].pool,
    slippageBps: 50,
    minAssetsOut: swapMinimumReceived(assetsOut, 50),
    priceImpactBps: 12n,
    dexGasEstimate: 100000n,
    maxAgeSeconds: 600,
    block: { number: 1, hash: "0x" + "11".repeat(32), timestamp: 0 },
    expiresAt: 600n,
  };
}
it("opens with 3.14 ETH, and holdings worth pi with or without it", () => {
  const worth = (symbols?: readonly DemoTokenSymbol[]) => {
    const { balances, notes, activity } = initialDemo(false, 0, symbols);
    for (const symbol of symbols ?? []) {
      const held = (notes[`${symbol}:aave`] ?? []).reduce((a, b) => a + b, 0n);
      expect(held).toBe(balances[symbol]);
    }
    expect(activity.every(({ amount }) => amount > 0n)).toBe(true);
    return DEMO_SYMBOLS.reduce(
      (sum, symbol) =>
        sum +
        (balances[symbol] * DEMO_USD_PRICES[symbol] * unit) / demoUnit(symbol),
      0n,
    );
  };
  const all = initialDemo(false, 0, DEMO_SYMBOLS);
  expect(all.balances.ETH).toBe(3_140_000_000_000_000_000n);
  expect(all.balances.USDC).toBe(23_829_126_535n);
  expect(initialDemo(true, 0, DEMO_SYMBOLS).balances.ETH).toBe(0n);
  for (const symbols of [
    DEMO_SYMBOLS,
    ["USDC", "USDT"],
    ["USDC", "ETH", "WETH", "wstETH"],
  ] as const)
    expect(worth(symbols)).toBe(31_415_926_535n);
});
describe("isolated preview account", () => {
  it("conserves wallet, private and pool balances through the complete flow", () => {
    const start = initialDemo(false, 0);
    let state = applyDemoOperation(
      start,
      { kind: "deposit", token: "USDC", amount: 100n * unit },
      "deposit",
      1,
    );
    expect(start.balances.USDC).toBe(28_915_926_535n);
    expect(state.wallet.USDC).toBe(start.wallet.USDC - 100n * unit);
    state = applyDemoOperation(
      state,
      {
        kind: "send",
        token: "USDC",
        amount: 40n * unit,
        method: "refundable",
        address: alex,
      },
      "send",
      2,
    );
    expect(state.pool.USDC).toBe(start.pool.USDC + 100n * unit);
    expect(() =>
      applyDemoOperation(
        state,
        { kind: "reclaim", transferId: "send" },
        "early",
        DEMO_DELAY + 1,
      ),
    ).toThrow(/7 days/);
    state = applyDemoOperation(
      state,
      { kind: "reclaim", transferId: "send" },
      "reclaim",
      DEMO_DELAY + 2,
    );
    expect(state.balances.USDC).toBe(start.balances.USDC + 100n * unit);
    expect(() =>
      applyDemoOperation(
        state,
        { kind: "reclaim", transferId: "send" },
        "replay",
        DEMO_DELAY + 3,
      ),
    ).toThrow(/settled/);
    state = applyDemoOperation(
      state,
      { kind: "withdraw", token: "USDC", amount: 100n * unit },
      "withdraw",
    );
    expect(state.balances).toEqual(start.balances);
    expect(state.wallet).toEqual(start.wallet);
    expect(state.pool).toEqual(start.pool);
  });
  it("opens with a history of deposits and a received payment that adds up to its balances", () => {
    const state = initialDemo(false, 0);
    expect(state.activity.map(({ kind, token }) => `${kind} ${token}`)).toEqual(
      [
        "send USDT",
        "receive USDC",
        "deposit USDT",
        "deposit USDC",
        "deposit USDC",
      ],
    );
    const net = (token: "USDC" | "USDT") =>
      state.activity
        .filter((entry) => entry.token === token)
        .reduce(
          (sum, { kind, amount }) => sum + (kind === "send" ? -amount : amount),
          0n,
        );
    expect(net("USDC")).toBe(state.balances.USDC);
    expect(net("USDT")).toBe(state.balances.USDT);
  });
  it("claims exactly once and never claims an outgoing transfer", () => {
    const state = initialDemo();
    expect(() =>
      applyDemoOperation(
        state,
        { kind: "receive", transferId: "sent" },
        "invalid",
      ),
    ).toThrow(/recipient/);
    const claimed = applyDemoOperation(
      state,
      { kind: "receive", transferId: "welcome" },
      "claim",
    );
    expect(claimed.balances.USDC).toBe(state.balances.USDC + 125n * unit);
    expect(claimed.pool).toEqual(state.pool);
    expect(() =>
      applyDemoOperation(
        claimed,
        { kind: "receive", transferId: "welcome" },
        "replay",
      ),
    ).toThrow(/settled/);
  });
  it("rejects malformed amounts and overspending without changing state", () => {
    for (const amount of [
      "0",
      "-1",
      "1e9",
      "NaN",
      "Infinity",
      "0.0000001",
      "1000001",
    ])
      expect(() => demoAmount(amount)).toThrow();
    const empty = initialDemo(true);
    expect(() =>
      applyDemoOperation(
        empty,
        {
          kind: "send",
          token: "USDT",
          amount: unit,
          method: "direct",
          address: alex,
        },
        "bad",
      ),
    ).toThrow(/available/);
    expect(empty.activity).toEqual([]);
    expect(empty.balances.USDT).toBe(0n);
  });
  it("binds imported files to pending incoming demo transfers and rejects real transfers", () => {
    const state = initialDemo();
    const transfer = state.transfers[0];
    expect(readDemoTransfer(encodeDemoTransfer(transfer), state).id).toBe(
      "welcome",
    );
    expect(() =>
      readDemoTransfer(
        encodeDemoTransfer({ ...transfer, amount: 999n }),
        state,
      ),
    ).toThrow(/addressed/);
    expect(() =>
      readDemoTransfer(
        JSON.stringify({ format: "seal-transfer", version: 1 }),
        state,
      ),
    ).toThrow(/demo transfers only/);
    expect(() =>
      readDemoTransfer(encodeDemoTransfer(state.transfers[1]), state),
    ).toThrow(/addressed/);
    const claimed = applyDemoOperation(
      state,
      { kind: "receive", transferId: transfer.id },
      "claimed",
    );
    expect(() =>
      readDemoTransfer(encodeDemoTransfer(transfer), claimed),
    ).toThrow(/already/);
  });
  it("accepts only separate, validated demo request links", () => {
    const request = {
      format: "seal-demo-request",
      version: 1,
      token: "USDT",
      amount: "12.34",
      recipient: "Alex (demo)",
    };
    const hash = (value: unknown) =>
      "#demo-request=" + encodeURIComponent(JSON.stringify(value));
    expect(readDemoRequest(hash(request))).toEqual(request);
    expect(readDemoRequest("#request=real-protocol")).toBeNull();
    for (const invalid of [
      { ...request, version: undefined },
      { ...request, version: 2 },
      { ...request, amount: "-1" },
      { ...request, token: "DOGE" },
      { ...request, recipient: "attacker" },
      { ...request, format: "seal-request" },
    ])
      expect(() => readDemoRequest(hash(invalid))).toThrow();
  });
});

it("Base accounts exclude unsupported funds, transfers and activity", () => {
  const base = initialDemo(false, 0, ["USDC", "WETH", "wstETH"]);
  expect(base.balances.USDT).toBe(0n);
  expect(base.pool.USDT).toBe(0n);
  expect(base.transfers.some((transfer) => transfer.token === "USDT")).toBe(
    false,
  );
  expect(base.activity.some((entry) => entry.token === "USDT")).toBe(false);
});
it("swaps conserve backing with different token decimals and collect the 0.1% fee separately", () => {
  const before = initialDemo(false, 0, [
    "USDC",
    "USDT",
    "WETH",
    "WBTC",
    "wstETH",
  ]);
  const after = applyDemoOperation(
    before,
    {
      kind: "swap",
      token: "USDC",
      to: "WETH",
      amount: 3500n * unit,
      quote: marketQuote(3500n * unit),
    },
    "swap",
    0,
    {
      ...preview,
      protocolFees: { ...preview.protocolFees, otherSwapBps: 10 },
    } as Config,
  );
  expect(after.balances.USDC).toBe(before.balances.USDC - 3503500000n);
  expect(after.balances.WETH).toBe(10n ** 18n);
  expect(after.pool.WETH - before.pool.WETH).toBe(after.balances.WETH);
  expect(after.pool.USDC - after.balances.USDC).toBe(
    before.pool.USDC - before.balances.USDC,
  );
  expect(before.pool.USDC - after.pool.USDC).toBe(3503500000n);
  expect(after.wallet).toEqual(before.wallet);
  expect(() =>
    applyDemoOperation(
      before,
      {
        kind: "swap",
        token: "USDC",
        to: "WETH",
        amount: before.balances.USDC,
        quote: marketQuote(before.balances.USDC),
      },
      "overspend",
      0,
      {
        ...preview,
        protocolFees: { ...preview.protocolFees, otherSwapBps: 10 },
      } as Config,
    ),
  ).toThrow(/fee/);
  expect(() =>
    applyDemoOperation(
      before,
      {
        kind: "swap",
        token: "USDC",
        to: "USDC",
        amount: unit,
        quote: marketQuote(unit),
      },
      "same",
    ),
  ).toThrow(/different/);
  expect(before.balances.WETH).toBe(0n);
});

it("launch swaps charge zero and can use the entire example balance", () => {
  const before = initialDemo(false, 0);
  const after = applyDemoOperation(
    before,
    {
      kind: "swap",
      token: "USDC",
      to: "WETH",
      amount: before.balances.USDC,
      quote: marketQuote(before.balances.USDC),
    },
    "launch",
    0,
    preview as Config,
  );
  expect(after.balances.USDC).toBe(0n);
  expect(after.balances.WETH).toBe(
    (before.balances.USDC * 10n ** 18n) / (3500n * unit),
  );
});

it("accepts only demo transfers and rejects real transfer files", () => {
  const state = initialDemo();
  const file = encodeDemoTransfer(state.transfers[0]);
  expect(readDemoTransfer(file, state).id).toBe("welcome");
  const transfer = JSON.parse(file);
  for (const invalid of [
    { ...transfer, format: "seal-transfer" },
    { ...transfer, version: undefined },
    { ...transfer, version: 2 },
  ])
    expect(() => readDemoTransfer(JSON.stringify(invalid), state)).toThrow();
});

it("credits the reviewed market output and rejects stale or mismatched sandbox quotes", () => {
  const before = initialDemo(false, 0);
  const quote = {
    ...marketQuote(unit),
    assetsOut: 123456789n,
    minAssetsOut: swapMinimumReceived(123456789n, 50),
  };
  const operation = {
    kind: "swap" as const,
    token: "USDC" as const,
    to: "WETH" as const,
    amount: unit,
    quote,
  };
  expect(
    applyDemoOperation(before, operation, "live-output", 0, preview as Config)
      .balances.WETH,
  ).toBe(123456789n);
  expect(() =>
    applyDemoOperation(before, operation, "expired", 600001, preview as Config),
  ).toThrow(/expired/);
  for (const change of [
    { amountIn: 2n * unit },
    { chainId: 8453n },
    { minAssetsOut: 1n },
  ])
    expect(() =>
      applyDemoOperation(
        before,
        { ...operation, quote: { ...quote, ...change } },
        "changed",
        0,
        preview as Config,
      ),
    ).toThrow(/quote/);
  expect(before.balances.WETH).toBe(0n);
});

it("sandbox deposits and withdrawals move the full amount at every configured rate", () => {
  const start = initialDemo(false, 0);
  const amount = 100n * unit;
  const config = {
    ...preview,
    protocolFees: { yieldBps: 1000, stableSwapBps: 50, otherSwapBps: 50 },
  } as Config;
  const deposited = applyDemoOperation(
    start,
    { kind: "deposit", token: "USDC", amount },
    "full-deposit",
    1,
    config,
  );
  expect(start.wallet.USDC - deposited.wallet.USDC).toBe(amount);
  expect(deposited.balances.USDC - start.balances.USDC).toBe(amount);
  expect(deposited.pool.USDC - start.pool.USDC).toBe(amount);
  const withdrawn = applyDemoOperation(
    deposited,
    { kind: "withdraw", token: "USDC", amount },
    "full-withdraw",
    2,
    config,
  );
  expect(withdrawn.wallet.USDC).toBe(start.wallet.USDC);
  expect(withdrawn.balances.USDC).toBe(start.balances.USDC);
  expect(withdrawn.pool.USDC).toBe(start.pool.USDC);
});

describe("plain and yield-bearing balances", () => {
  const config = preview as Config;
  const swap = (
    state: ReturnType<typeof initialDemo>,
    flags: { fromEarning?: boolean; toEarning?: boolean },
    amount = 3500n * unit,
  ) =>
    applyDemoOperation(
      state,
      {
        kind: "swap",
        token: "USDC",
        to: "WETH",
        amount,
        quote: marketQuote(amount),
        ...flags,
      },
      "swap",
      0,
      config,
    );

  it("receives the earning version unless plain is asked for", () => {
    const before = initialDemo(false, 0, ["USDC", "WETH"]);
    const earning = swap(before, {});
    expect(earning.idleBalances?.WETH ?? 0n).toBe(0n);
    expect(earning.balances.WETH).toBe(10n ** 18n);
    const plain = swap(before, { toEarning: false });
    expect(plain.idleBalances?.WETH).toBe(10n ** 18n);
    expect(plain.balances.WETH).toBe(10n ** 18n);
  });

  it("sells only the balance the swap names", () => {
    const before = {
      ...initialDemo(false, 0, ["USDC", "WETH"]),
      idleBalances: { USDC: 1000n * unit },
    };
    expect(() => swap(before, { fromEarning: false })).toThrow(
      "plain balance must cover",
    );
    const fromPlain = swap(before, { fromEarning: false }, 1000n * unit);
    expect(fromPlain.idleBalances?.USDC).toBe(0n);
    expect(fromPlain.balances.USDC).toBe(before.balances.USDC - 1000n * unit);
    const fromEarning = swap(before, { fromEarning: true });
    expect(fromEarning.idleBalances?.USDC).toBe(1000n * unit);
    const all = before.balances.USDC;
    expect(() => swap(before, { fromEarning: true }, all)).toThrow(
      "earning balance must cover",
    );
  });

  it("spends plain funds first when a swap does not say which", () => {
    const before = {
      ...initialDemo(false, 0, ["USDC", "WETH"]),
      idleBalances: { USDC: 1000n * unit },
    };
    const after = swap(before, {});
    expect(after.idleBalances?.USDC).toBe(0n);
    expect(after.balances.USDC).toBe(before.balances.USDC - 3500n * unit);
  });
});
describe("sandbox payments to SEAL addresses", () => {
  it("uses example addresses in the live format that the live app refuses to pay", () => {
    for (const name of ["You", "Alex", "Sam"] as const) {
      const address = sandboxAddress(name);
      expect(address.startsWith("SEAL_")).toBe(true);
      expect(contactAddressProblem(address, 1)).toBeUndefined();
      expect(isSandboxAddress(address)).toBe(true);
      expect(sandboxAddressProblem(address)).toMatch(/sandbox/);
    }
    expect(isSandboxAddress("SEAL_notanaddress")).toBe(false);
  });
  it("lands a direct payment final, keeps a reclaimable one pending and cancels a link", () => {
    let state = initialDemo(true, 0);
    state = applyDemoOperation(
      state,
      { kind: "deposit", token: "USDC", amount: 100n * unit },
      "deposit",
      0,
    );
    state = applyDemoOperation(
      state,
      {
        kind: "send",
        token: "USDC",
        amount: 10n * unit,
        method: "direct",
        address: alex,
      },
      "direct",
      1,
    );
    expect(state.transfers[0]).toMatchObject({
      kind: "direct",
      state: "final",
      address: alex,
    });
    expect(() =>
      applyDemoOperation(
        state,
        { kind: "reclaim", transferId: "direct" },
        "x",
        DEMO_DELAY * 2,
      ),
    ).toThrow(/settled/);
    state = applyDemoOperation(
      state,
      {
        kind: "send",
        token: "USDC",
        amount: 20n * unit,
        method: "refundable",
        address: alex,
      },
      "refundable",
      2,
    );
    expect(state.transfers[0]).toMatchObject({ state: "pending" });
    expect(() =>
      applyDemoOperation(
        state,
        {
          kind: "send",
          token: "USDC",
          amount: unit,
          method: "link",
          linkFor: 60_000,
        },
        "short",
        3,
      ),
    ).toThrow(/at least 1 hour/);
    state = applyDemoOperation(
      state,
      {
        kind: "send",
        token: "USDC",
        amount: 5n * unit,
        method: "link",
        linkFor: DEMO_DELAY,
      },
      "link",
      3,
    );
    expect(state.transfers[0]).toMatchObject({
      kind: "link",
      state: "pending",
    });
    expect(state.transfers[0].address).toBeUndefined();
    expect(state.balances.USDC).toBe(65n * unit);
    expect(() =>
      applyDemoOperation(
        state,
        { kind: "cancel", transferId: "refundable" },
        "x",
        4,
      ),
    ).toThrow(/link/);
    state = applyDemoOperation(
      state,
      { kind: "cancel", transferId: "link" },
      "cancel",
      4,
    );
    expect(state.transfers[0].state).toBe("cancelled");
    expect(state.balances.USDC).toBe(70n * unit);
  });
  it("takes a sponsored deposit's fee from the amount, never more than 10%", () => {
    const state = initialDemo(true, 0);
    const next = applyDemoOperation(
      state,
      { kind: "deposit", token: "USDC", amount: 100n * unit, fee: 2n * unit },
      "sponsored",
      0,
    );
    expect(next.balances.USDC).toBe(98n * unit);
    expect(next.wallet.USDC).toBe(state.wallet.USDC - 100n * unit);
    expect(() =>
      applyDemoOperation(
        state,
        { kind: "deposit", token: "USDC", amount: 10n * unit, fee: 2n * unit },
        "costly",
        0,
      ),
    ).toThrow(/10%/);
  });
});
