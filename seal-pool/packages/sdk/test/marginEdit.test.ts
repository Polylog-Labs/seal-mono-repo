import {
  getAddress,
  Interface,
  MaxUint256,
  ZeroAddress,
  ZeroHash,
} from "ethers";
import { expect, it, vi } from "vitest";
import {
  checkMarginEdit,
  marginAction,
  marginInput,
  POOL_MARGIN,
  PUBLIC_MARGIN,
  type MarginFund,
  type MarginOrder,
  type MarginReduce,
} from "../src/stark/margin.js";
import { hex, RECIPIENT, USDC, wallet } from "./support/withdrawal.js";

const owner = getAddress(RECIPIENT);
const account = "0x0000000000000000000000000000000000000001";
const salt = hex(3);
const pair = {
  account,
  salt,
  nonce: 3n,
  collateral: USDC.token,
  debt: "0x0000000000000000000000000000000000000002",
  poolFee: 500,
  deadline: 1000,
};
const increase = {
  ...pair,
  operation: 0,
  margin: 4n,
  flashAmount: 7n,
  maxDebt: 10n,
  maxSwapInput: 9n,
  maxFlashFee: 1n,
  minAssetsOut: 1n,
  minHealthFactor: 12n * 10n ** 17n,
} as const;
const reduce: MarginReduce = {
  ...pair,
  operation: 3,
  flashAmount: 6n,
  maxDebt: 10n,
  withdrawAmount: 11n,
  maxProtocolFee: 1n,
  maxSwapInput: 9n,
  maxFlashFee: 1n,
  minAssetsOut: 1n,
  minHealthFactor: 12n * 10n ** 17n,
};
const credit = { token: USDC.token, precommitment: hex(13), hint: hex(14) };

it.each([
  { ...pair, operation: 1, margin: 1n },
  { ...pair, operation: 2, margin: 2n },
  increase,
  { ...increase, operation: 7 },
] satisfies MarginFund[])(
  "keeps the existing account and uses the funding asset for operation $operation",
  (order) => {
    const token = [2, 7].includes(order.operation)
      ? pair.debt
      : pair.collateral;
    expect(marginInput(order)).toBe(token);
    const action = marginAction(order, owner, account, salt, {
      ...credit,
      token,
    });
    expect(action).toMatchObject({
      ...pair,
      margin: order.margin,
      controller: owner,
      settlementPosition: token,
      refundPrecommitment: 13n,
      outputPrecommitment: 0n,
      eModeCategory: 0,
      withdrawAmount: 0n,
      relayer: ZeroAddress,
    });
    const call = PUBLIC_MARGIN.encodeFunctionData("execute", [
      marginAction(order, owner, account, salt),
      "0x",
      "0x",
    ]);
    const [publicAction] = PUBLIC_MARGIN.decodeFunctionData("execute", call);
    expect(publicAction.nonce).toBe(pair.nonce);
    expect(publicAction.recoveryHash).toBe(ZeroHash);
    expect(publicAction.refundPrecommitment).toBe(0n);
  },
);

it.each([3, 8] as const)(
  "binds the partial repayment, withdrawal and idle credit for operation %i",
  (operation) => {
    const action = marginAction(
      { ...reduce, operation },
      owner,
      account,
      salt,
      credit,
    );
    const call = POOL_MARGIN.encodeFunctionData("settle", [action, "0x"]);
    const [signed] = POOL_MARGIN.decodeFunctionData("settle", call);
    expect(signed.flashAmount).toBe(6n);
    expect(signed.withdrawAmount).toBe(11n);
    expect(signed.outputPrecommitment).toBe(13n);
    expect(signed.refundPrecommitment).toBe(0n);
    expect(signed.minSharesOut).toBe(1n);
    expect(signed.minHealthFactor).toBe(reduce.minHealthFactor);
    expect(signed.maxProtocolFee).toBe(1n);
  },
);

it("rejects account substitutions, sponsored edits, category changes and ambiguous full exits", () => {
  const build = (order: MarginOrder, sponsor?: string) =>
    marginAction(order, owner, account, salt, undefined, sponsor);
  expect(() => build(increase, owner)).toThrow();
  for (const patch of [
    { account: owner },
    { salt: hex(4) },
    { nonce: 0n },
    { nonce: undefined },
    { eModeCategory: 8 },
    { withdrawAmount: 10n },
  ])
    expect(() => build({ ...increase, ...patch } as MarginOrder)).toThrow();
  for (const patch of [
    { flashAmount: 0n },
    { flashAmount: 10n },
    { flashAmount: undefined },
    { withdrawAmount: 0n },
    { withdrawAmount: MaxUint256 },
    { withdrawAmount: 10n },
    { minHealthFactor: 10n ** 18n },
    { maxProtocolFee: -1n },
  ])
    expect(() =>
      build({ ...reduce, operation: 8, ...patch } as MarginOrder),
    ).toThrow();
});

it("rechecks the on-chain market and sequence before approving or proving an edit", async () => {
  const { rpc } = wallet({ chainId: 1n });
  const abi = new Interface([
    "function nonce() view returns(uint256)",
    "function collateral() view returns(address)",
    "function debt() view returns(address)",
  ]);
  vi.spyOn(rpc, "call").mockImplementation(async ({ to, data }) => {
    expect(to).toBe(account);
    const method = abi.getFunction(String(data))!.name as
      | "nonce"
      | "collateral"
      | "debt";
    return abi.encodeFunctionResult(method, [pair[method]]);
  });
  await checkMarginEdit(rpc, increase);
  for (const mismatch of [
    { nonce: 2n },
    { debt: account },
    { collateral: account },
  ])
    await expect(
      checkMarginEdit(rpc, { ...reduce, ...mismatch }),
    ).rejects.toThrow("position changed");
});
