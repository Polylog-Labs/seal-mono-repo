import { expect, it } from "vitest";
import ethereum from "../../../config/ethereum/mainnet-config.json";
import base from "../../../config/base/mainnet-config.json";
import { validateConfig } from "./config";

for (const [network, chainId, record, block, count] of [
  ["ethereum", 1, ethereum, 26729184, 12],
  ["base", 8453, base, 76364264, 7],
] as const) {
  it(`loads the ${network} pool and its registered positions from the public records`, () => {
    const config = validateConfig(record);
    expect(config.chainId).toBe(chainId);
    expect(config.local).toBe(false);
    expect(config.preview).toBeFalsy();
    expect(config.pool).toBe("0x98F828439CeFe5c808a388300Cbd5a07d35Aa8C3");
    expect(config.rpcPolicy?.checkpoint.number).toBe(block);
    expect(config.walletDeployment?.fromBlock).toBe(block);
    expect(config.tokens).toHaveLength(chainId === 8453 ? 4 : 7);
    expect(config.sealPool?.positions).toHaveLength(count);
    expect(config.relayerUrl).toBe(`https://intent-${network}.sealpool.app`);
  });

  it(`loads the finalized ${network} margin adapters`, () => {
    const deployments = validateConfig(record).sealPool?.marginAdapters;
    expect(deployments).toHaveLength(1);
    const [margin] = deployments!;
    expect(margin.open).toBe(true);
    expect(margin.fromBlock).toBe(chainId === 1 ? 26731315 : 76393963);
    expect(new Set(margin.creationTxs).size).toBe(4);
    expect(Object.keys(margin.codeHashes)).toHaveLength(chainId === 1 ? 8 : 6);
  });
}

it("uses the network to distinguish margin roles at shared addresses", () => {
  const [l1] = ethereum.sealPool.marginAdapters;
  const [l2] = base.sealPool.marginAdapters;
  expect(l1.fees).toBe(l2.walletAdapter);
  expect(l1.walletAdapter).toBe(l2.poolAdapter);
  expect(l1.poolAdapter).toBe(l2.sponsor);

  for (const [record, other] of [
    [ethereum, base],
    [base, ethereum],
  ]) {
    const mixed = {
      ...record,
      sealPool: {
        ...record.sealPool,
        marginAdapters: other.sealPool.marginAdapters,
      },
    };
    expect(() => validateConfig(mixed)).toThrow("Invalid margin deployment.");
  }
});
