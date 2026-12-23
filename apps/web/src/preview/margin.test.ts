import { expect, it } from "vitest";
import { testMarket } from "../../e2e/fixtures/margin-market";
import { quoteOpen, quoteClose } from "../margin/quotes";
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
