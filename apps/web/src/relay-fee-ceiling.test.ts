import { expect, it, vi } from "vitest";
import { Interface, ZeroAddress } from "ethers";
import {
  checkMainnetFee,
  checkMainnetRfqFee,
  feeCeilingWei,
  feeTokenCeiling,
} from "./relay-fee-ceiling";
import { accountRpc } from "./rpc";
import type { Config } from "./types";

vi.mock("./rpc", () => ({
  accountRpc: vi.fn(),
  latestBlock: async () => ({ number: 33, timestamp: 1000, baseFeePerGas: 8n }),
}));
const id = "0x" + "0".repeat(64);
const pool = "0x" + "1".repeat(40);
const config = {
  chainId: 1,
  sealPool: {
    pool,
    positions: [{ id, token: ZeroAddress, mode: "idle", decimals: 18 }],
  },
} as unknown as Config;

it("enforces an exact native ceiling for a background claim, independent of its payment value", async () => {
  vi.mocked(accountRpc).mockReturnValue({
    getFeeData: async () => ({ maxPriorityFeePerGas: 1n }),
  } as never);
  const cap = feeCeilingWei("transfer", 10n);
  await checkMainnetFee(config, "transfer", id, cap);
  await expect(
    checkMainnetFee(config, "transfer", id, cap + 1n),
  ).rejects.toThrow(/exceeds/);
  expect(feeCeilingWei("transfer", 10n, true)).toBeGreaterThan(cap);
});

it("uses the pool's pinned-block Aave share conversion", async () => {
  const iface = new Interface([
    "function previewDeposit(address,uint256,uint256) view returns(uint256)",
  ]);
  const call = vi.fn(async (tx: { data: string; blockTag: number }) => {
    expect(tx.blockTag).toBe(33);
    const [token, mode, amount] = iface.decodeFunctionData(
      "previewDeposit",
      tx.data,
    );
    expect(token).toBe(ZeroAddress);
    expect(mode).toBe(1n);
    return iface.encodeFunctionResult("previewDeposit", [amount * 3n]);
  });
  vi.mocked(accountRpc).mockReturnValue({
    call,
    getFeeData: async () => ({ maxPriorityFeePerGas: 1n }),
  } as never);
  const aave = {
    ...config,
    sealPool: {
      ...config.sealPool!,
      positions: config.sealPool!.positions.map((p) => ({
        ...p,
        mode: "aave" as const,
      })),
    },
  };
  await checkMainnetFee(
    aave,
    "withdraw",
    id,
    feeCeilingWei("withdraw", 10n) * 3n,
  );
  expect(call).toHaveBeenCalledOnce();
});

it("rounds a token ceiling in smallest units and rejects a missing price", () => {
  expect(feeTokenCeiling(10n ** 15n, 6, 2000n, 1n)).toBe(2_000_000n);
  expect(feeTokenCeiling(1n, 6, 2000n, 1n)).toBe(1n);
  expect(() => feeTokenCeiling(1n, 6, 2000n, 0n)).toThrow();
});

it("requires a disclosed mainnet maker charge and checks its upper bound", async () => {
  vi.mocked(accountRpc).mockReturnValue({
    getFeeData: async () => ({ maxPriorityFeePerGas: 1n }),
  } as never);
  await expect(checkMainnetRfqFee(config, id)).rejects.toThrow(/disclose/);
  await checkMainnetRfqFee(config, id, "0");
  const limit = feeCeilingWei("rfq", 10n);
  await checkMainnetRfqFee(config, id, String(limit));
  await expect(
    checkMainnetRfqFee(config, id, String(limit + 1n)),
  ).rejects.toThrow(/exceeds/);
});
