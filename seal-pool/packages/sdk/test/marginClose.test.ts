import { VoidSigner } from "ethers";
import { expect, it, vi } from "vitest";
import { ROOT_LABELS } from "../src/root.js";
import {
  marginAccount,
  marginController,
  POOL_MARGIN,
  type MarginClose,
} from "../src/stark/margin.js";
import { rootKey, rootSeed } from "../src/stark/memo.js";
import { hex, RECIPIENT, SENT_TX, USDC, wallet } from "./support/withdrawal.js";

function close(operation: 4 | 8, estimate: bigint) {
  const { w, rpc } = wallet({ chainId: 1n });
  const adapter = "0x0000000000000000000000000000000000000001";
  const implementation = "0x0000000000000000000000000000000000000002";
  w.options.adapters = { margin: adapter };
  vi.spyOn(rpc, "call").mockImplementation(async ({ data }) => {
    if (data === POOL_MARGIN.encodeFunctionData("POOL"))
      return POOL_MARGIN.encodeFunctionResult("POOL", [w.options.pool]);
    if (data === POOL_MARGIN.encodeFunctionData("IMPLEMENTATION"))
      return POOL_MARGIN.encodeFunctionResult("IMPLEMENTATION", [
        implementation,
      ]);
    throw new Error("Unexpected adapter call");
  });
  const salt = hex(3);
  const key = rootKey(rootSeed(w.options.words), ROOT_LABELS.margin);
  const controller = marginController(key, w.options.chainId, adapter, salt);
  const order: MarginClose = {
    operation,
    account: marginAccount(adapter, implementation, controller.address, salt),
    salt,
    collateral: USDC.token,
    debt: "0x0000000000000000000000000000000000000004",
    poolFee: 500,
    nonce: 1n,
    deadline: 1_500,
    maxDebt: 10n,
    maxSwapInput: 12n,
    maxFlashFee: 1n,
    minAssetsOut: 5n,
    maxProtocolFee: 1n,
  };
  const estimateGas = vi.fn(async (_call: object) => estimate);
  const sendTransaction = vi.fn(async (_call: unknown) => ({
    hash: SENT_TX,
    wait: async () => ({ hash: SENT_TX, status: 1 }),
  }));
  const signer = Object.assign(new VoidSigner(RECIPIENT), {
    estimateGas,
    sendTransaction,
  });
  return {
    settle: () => w.closeMargin(signer, adapter, order, USDC.token),
    estimateGas,
    sendTransaction,
  };
}

it.each([
  [4, 809_387n, 1_011_734n],
  [8, 722_658n, 903_323n],
  [4, 14_000_000n, 16_777_216n],
] as const)(
  "buffers margin operation %i estimated at %s gas",
  async (op, gas, limit) => {
    const { settle, estimateGas, sendTransaction } = close(op, gas);
    await settle();
    expect(estimateGas).toHaveBeenCalledTimes(1);
    expect(sendTransaction).toHaveBeenCalledTimes(1);
    expect(sendTransaction).toHaveBeenCalledWith(
      expect.objectContaining({
        ...estimateGas.mock.calls[0][0],
        gasLimit: limit,
      }),
    );
  },
);

it("refuses an over-limit Ethereum close before requesting a transaction", async () => {
  const { settle, sendTransaction } = close(4, 16_777_217n);
  await expect(settle()).rejects.toThrow(
    "exceeds the Ethereum transaction gas limit",
  );
  expect(sendTransaction).not.toHaveBeenCalled();
});
