import { Interface, ZeroHash } from "ethers";
import { expect, it } from "vitest";
import { POOL_MARGIN, PUBLIC_MARGIN } from "@seal-pool/sdk/stark";
import { testMarket } from "../../e2e/fixtures/margin-market";
import { actionFunding } from "./funding-history";
import type { MarginPosition } from "./quotes";

const events = new Interface([
  "event Transfer(address indexed from,address indexed to,uint256 amount)",
  "event ProtocolFeeAccrued(address indexed token,uint256 amount)",
]);
const walletAdapter = "0x0000000000000000000000000000000000000001";
const poolAdapter = "0x0000000000000000000000000000000000000002";
const account = "0x0000000000000000000000000000000000000003";
const other = "0x0000000000000000000000000000000000000004";

function log(abi: Interface, address: string, event: string, args: unknown[]) {
  return { address, ...abi.encodeEventLog(abi.getEvent(event)!, args) };
}
const receipt = (...logs: ReturnType<typeof log>[]) => ({ logs });
const transfer = (token: string, from: string, to: string, amount: bigint) =>
  log(events, token, "Transfer", [from, to, amount]);

it.each(["wallet", "seal"] as const)(
  "reconstructs actual %s contributions and net partial payouts without counting swaps or gas",
  (funding) => {
    const market = testMarket();
    const { WETH, USDC } = market.reserves;
    const adapter = funding === "wallet" ? walletAdapter : poolAdapter;
    const position = {
      account,
      funding,
      instrument: market.instrument,
      side: "long",
      deployment: { walletAdapter, poolAdapter },
    } as MarginPosition;
    const done = (op: number, n: bigint) =>
      funding === "wallet"
        ? log(PUBLIC_MARGIN, adapter, "MarginExecuted", [account, op, n, 0n])
        : log(POOL_MARGIN, adapter, "Executed", [account, op, n, ZeroHash]);
    const history = receipt(
      transfer(USDC.address, other, adapter, 300n),
      transfer(WETH.address, adapter, account, 100n),
      transfer(WETH.address, account, other, 200n),
      done(0, 0n),
      transfer(USDC.address, adapter, account, 80n),
      transfer(USDC.address, account, adapter, 5n),
      done(2, 1n),
      transfer(WETH.address, account, adapter, 50n),
      log(events, adapter, "ProtocolFeeAccrued", [WETH.address, 2n]),
      transfer(WETH.address, adapter, other, 48n),
      done(3, 2n),
    );
    expect(actionFunding(market, position, history, 0n)).toEqual({
      reserve: WETH,
      amount: 100n,
    });
    expect(actionFunding(market, position, history, 1n)).toEqual({
      reserve: USDC,
      amount: 75n,
    });
    expect(actionFunding(market, position, history, 2n)).toEqual({
      reserve: WETH,
      amount: -48n,
    });
    expect(() => actionFunding(market, position, history, 3n)).toThrow(
      /cash flow/,
    );
    expect(() =>
      actionFunding(
        market,
        position,
        receipt(transfer(USDC.address, adapter, account, 1n), done(0, 0n)),
        0n,
      ),
    ).toThrow(/cash flow/);
  },
);
