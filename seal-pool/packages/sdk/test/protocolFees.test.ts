import { describe, expect, it } from "vitest";
import { Interface, getAddress, type Provider } from "ethers";
import {
  MAX_PROTOCOL_FEE_BPS,
  PROTOCOL_FEE_DELAY,
  readProtocolFees,
} from "../src/protocolFees.js";

const INTENT = getAddress("0x1000000000000000000000000000000000000001");
const abi = new Interface([
  "function feeBps() view returns (uint16)",
  "function pendingFeeBps() view returns (uint16)",
  "function feeAvailableAt() view returns (uint64)",
  "function MAX_FEE_BPS() view returns (uint16)",
  "function FEE_INCREASE_DELAY() view returns (uint256)",
]);

/** A chain answering the fee contract's getters from tables; anything else reverts. */
function chain(values: Record<string, Record<string, bigint>>) {
  const calls: { to: string; blockTag?: unknown }[] = [];
  const provider = {
    provider: null,
    getBlockNumber: async () => 77,
    call: async (tx: { to: string; data: string; blockTag?: unknown }) => {
      calls.push({ to: getAddress(tx.to), blockTag: tx.blockTag });
      const fn = abi.parseTransaction({ data: tx.data })!;
      const value = values[getAddress(tx.to)]?.[fn.name];
      if (value === undefined) throw new Error("execution reverted");
      return abi.encodeFunctionResult(fn.name, [value]);
    },
  } as unknown as Provider;
  return { provider, calls };
}

const intent = (over: Record<string, bigint> = {}) => ({
  feeBps: 0n,
  pendingFeeBps: 0n,
  feeAvailableAt: 0n,
  MAX_FEE_BPS: 25n,
  FEE_INCREASE_DELAY: BigInt(PROTOCOL_FEE_DELAY),
  ...over,
});

describe("readProtocolFees", () => {
  it("reads a zero fill fee as zero, at one block, without the pool", async () => {
    const { provider, calls } = chain({ [INTENT]: intent() });
    const fees = await readProtocolFees(provider, { intentAdapter: INTENT });
    expect(fees).toEqual({
      block: 77,
      intentFill: { bps: 0, cap: 25, pending: { bps: 0, availableAt: 0 } },
    });
    expect(calls.every((call) => call.to === INTENT)).toBe(true);
    expect(new Set(calls.map((call) => call.blockTag))).toEqual(
      new Set([77]),
    );
  });

  it("reads a nonzero fill fee and a scheduled increase", async () => {
    const { provider } = chain({
      [INTENT]: intent({
        feeBps: 5n,
        pendingFeeBps: 20n,
        feeAvailableAt: 1_900_000_000n,
      }),
    });
    const fees = await readProtocolFees(provider, { intentAdapter: INTENT }, 9);
    expect(fees.block).toBe(9);
    expect(fees.intentFill).toEqual({
      bps: 5,
      cap: 25,
      pending: { bps: 20, availableAt: 1_900_000_000 },
    });
  });

  it("reads nothing for a deployment without fee contracts", async () => {
    const { provider, calls } = chain({});
    expect(await readProtocolFees(provider, {})).toEqual({ block: 77 });
    expect(calls).toEqual([]);
  });

  it("reports a contract cap above 25 bps as read, as Sepolia's 30 bps adapter has", async () => {
    const { provider } = chain({ [INTENT]: intent({ MAX_FEE_BPS: 30n }) });
    const fees = await readProtocolFees(provider, { intentAdapter: INTENT });
    expect(fees.intentFill).toEqual({ bps: 0, cap: 30, pending: { bps: 0, availableAt: 0 } });
  });

  it("refuses rates above the 25 bps hard cap or another notice period", async () => {
    expect(MAX_PROTOCOL_FEE_BPS).toBe(25);
    for (const bad of [
      intent({ MAX_FEE_BPS: 10_001n }),
      intent({ feeBps: 26n, MAX_FEE_BPS: 25n }),
      intent({ feeBps: 26n, MAX_FEE_BPS: 30n }),
      intent({ pendingFeeBps: 26n, feeAvailableAt: 1n }),
      intent({ pendingFeeBps: 26n, feeAvailableAt: 1n, MAX_FEE_BPS: 30n }),
      intent({ FEE_INCREASE_DELAY: 86400n }),
    ]) {
      const { provider } = chain({ [INTENT]: bad });
      await expect(
        readProtocolFees(provider, { intentAdapter: INTENT }),
      ).rejects.toThrow();
    }
  });
});
