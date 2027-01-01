import { expect, it } from "vitest";
import { testMarket } from "../../e2e/fixtures/margin-market";
import {
  debtLimit,
  quoteAdjustment,
  quoteOpen,
  quoteClose,
  WAD,
} from "../margin/quotes";
import { positionValue, tokenUsd } from "../margin/valuation";
import { newDemoAccount, parseDemoAccount } from "./account-cache";
import {
  applyDemoMargin,
  demoMarginSources,
  demoMarginPositions,
  demoProceeds,
} from "./margin";

const encode = (v: unknown) =>
  JSON.stringify(v, (_, value) =>
    typeof value === "bigint" ? String(value) : value,
  );

it("keeps wallet-only Aave reserves outside SEAL through a reload and close", async () => {
  const market = testMarket(8453);
  const address = "0xcbb7c0000ab88b473b1f5afd9ef808440eed33bf";
  market.reserves.cbBTC = {
    ...market.reserves.WETH,
    id: 19,
    address,
    decimals: 8,
    price: 50_000_00000000n,
    settlement: false,
  };
  market.instrument = { base: "cbBTC", quote: "USDC" };
  const snapshot = newDemoAccount(["USDC", "WETH"]);
  const account = snapshot.account;
  const [source] = demoMarginSources(market, account, []).filter(
    (s) => s.symbol === "cbBTC",
  );
  expect(source).toMatchObject({ funding: "wallet", balance: 1_000_000_000n });
  const quote = await quoteOpen(market, "long", 1_000_000n, 200);
  const open = applyDemoMargin(
    market,
    account,
    { kind: "open", quote, source, closingBps: 2n },
    0n,
    crypto.randomUUID(),
    Date.now(),
  );
  expect(open.marginWallet?.[address]).toBe(999_000_000n);
  expect(open.activity[0]).toMatchObject({
    kind: "margin-open",
    token: "cbBTC",
    decimals: 8,
  });
  const saved = parseDemoAccount(encode({ ...snapshot, account: open }), [
    "USDC",
    "WETH",
  ])!.account;
  const [position] = demoMarginPositions(market, saved);
  const order = await quoteClose(market, position, 2n);
  const returned = await demoProceeds(market, position, order.poolFee);
  const closed = applyDemoMargin(
    market,
    saved,
    { kind: "close", position, order, closingBps: 2n },
    returned,
    crypto.randomUUID(),
    Date.now(),
  );
  expect(closed.marginWallet?.[address]).toBe(999_000_000n + returned);
  expect(closed.leveragedPositions).toHaveLength(0);
  expect(closed.balances).toEqual(account.balances);
  expect(closed.wallet).toEqual(account.wallet);
  expect(closed.pool).toEqual(account.pool);
  expect(demoMarginPositions({ ...market, reserves: {} }, saved)).toEqual([]);
  expect(
    parseDemoAccount(
      encode({
        ...snapshot,
        account: { ...open, marginWallet: { cbBTC: 10n } },
      }),
      ["USDC", "WETH"],
    ),
  ).toBeUndefined();
});

it.each(["wallet", "seal"] as const)(
  "accounts for %s contributions, proceeds and a full repayment after a reload",
  async (funding) => {
    const market = testMarket();
    const snapshot = newDemoAccount(["USDC", "WETH"]);
    const initial = snapshot.account;
    initial.balances.WETH = WAD;
    const from = (symbol: string) => ({
      id: symbol,
      symbol,
      funding,
      mode: "aave" as const,
      balance: WAD,
    });
    const quote = await quoteOpen(market, "long", WAD / 4n, 200);
    let current = applyDemoMargin(
      market,
      initial,
      { kind: "open", source: from("WETH"), quote, closingBps: 2n },
      0n,
      crypto.randomUUID(),
      Date.now(),
    );
    const reload = () =>
      parseDemoAccount(encode({ ...snapshot, account: current }), [
        "USDC",
        "WETH",
      ])!.account;
    const loaded = () => demoMarginPositions(market, reload())[0];
    const balance = funding === "seal" ? "balances" : "wallet";
    const untouched = funding === "seal" ? "wallet" : "balances";
    const initialPnl = positionValue(market, loaded()).pnl;
    for (const adjustment of ["add", "increase", "reduce", "repay"] as const) {
      const position = loaded();
      const amount =
        adjustment === "repay"
          ? debtLimit(position.debt)
          : adjustment === "reduce"
            ? position.debt / 4n
            : WAD / 10n;
      const updated = await quoteAdjustment(
        market,
        position,
        adjustment,
        amount,
        2n,
        250,
      );
      const symbol = adjustment === "repay" ? "USDC" : "WETH";
      const trade = {
        ...updated,
        position,
        kind: "edit" as const,
        adjustment,
        source: adjustment === "reduce" ? undefined : from(symbol),
      };
      const before = current[balance][symbol];
      const net =
        adjustment === "repay"
          ? position.debt
          : adjustment === "reduce"
            ? -updated.proceeds!
            : amount;
      current = applyDemoMargin(
        market,
        current,
        trade,
        updated.proceeds ?? 0n,
        crypto.randomUUID(),
        Date.now(),
      );
      expect(current[balance][symbol]).toBe(before - net);
      expect(current[untouched]).toEqual(initial[untouched]);
      const next = loaded();
      expect(next.account).toBe(position.account);
      expect(next.netFundingUsd).toBe(
        position.netFundingUsd! + tokenUsd(net, market.reserves[symbol]),
      );
      if (adjustment === "add")
        expect(positionValue(market, next).pnl).toBe(initialPnl);
      if (adjustment === "reduce" && funding === "seal")
        expect(current.idleBalances?.WETH).toBe(updated.proceeds);
      expect(() =>
        applyDemoMargin(
          market,
          current,
          trade,
          updated.proceeds ?? 0n,
          crypto.randomUUID(),
          Date.now(),
        ),
      ).toThrow("Review the position again.");
    }
    expect(loaded().debt).toBe(0n);
    expect(current.activity[0].kind).toBe("margin-fund");
  },
);
